#!/usr/bin/env python3
"""Dual-track local meeting transcription (MLX Whisper / Parakeet) + diarization & voiceprint ID.

Takes a recording folder containing `mic.wav` and/or `system.wav` (16kHz mono PCM),
creates a mixed `audio.wav` for playback, transcribes both tracks separately so the
local microphone track is 100% attributed to the user (default: "Me"), runs
diarization + voiceprint identification on the remote `system.wav` track, and writes
a WhoSpoke/Vibe-compatible `transcript.vibe.json` + `transcript_named.md`.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import wave
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("WHO_SPOKE_DATA_DIR", str(ROOT_DIR / "data"))).expanduser().resolve()
STATUS_FILE = DATA_DIR / "watch_status.json"
WHO_SPOKE_BIN = ROOT_DIR / "who-spoke"


def update_status(
    state: str,
    meeting: str,
    step: str,
    detail: str = "",
    progress: int = 0,
    last_completed: Optional[dict] = None,
) -> None:
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        prev = {}
        if STATUS_FILE.is_file():
            prev = json.loads(STATUS_FILE.read_text(encoding="utf-8"))
        payload = {
            "state": state,
            "currentFolder": f"{meeting} · {detail}" if detail and state != "idle" else meeting,
            "progress": progress,
            "message": detail,
            "step": step,
            "detail": detail,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
            "lastResult": last_completed if last_completed is not None else prev.get("lastResult"),
        }
        tmp = STATUS_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, STATUS_FILE)
    except Exception:
        pass


def send_macos_notification(title: str, subtitle: str, body: str) -> None:
    def esc(s: str) -> str:
        return s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")

    script = f'display notification "{esc(body)}" with title "{esc(title)}" subtitle "{esc(subtitle)}"'
    subprocess.run(["osascript", "-e", script], check=False, capture_output=True)


def load_wav_16k(path: Path) -> Tuple[np.ndarray, int]:
    if not path.is_file() or path.stat().st_size <= 44:
        return np.zeros(0, dtype=np.float32), 16000
    with wave.open(str(path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        frames = wf.readframes(wf.getnframes())
    if not frames:
        return np.zeros(0, dtype=np.float32), sr
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    return audio, sr


def save_wav_16k(path: Path, audio: np.ndarray, sr: int = 16000) -> None:
    pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def has_speech_energy(audio: np.ndarray, threshold_rms: float = 0.0015, threshold_peak: float = 0.008) -> bool:
    if audio.size < 8000:
        return False
    if float(np.max(np.abs(audio))) < threshold_peak:
        return False
    # Check 95th percentile of 0.5s window RMS so short or quiet utterances still register
    win = 8000
    n = audio.size // win
    if n == 0:
        return float(np.sqrt(np.mean(audio * audio))) >= threshold_rms
    blocks = audio[: n * win].reshape(n, win)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1))
    return float(np.percentile(rms, 95)) >= threshold_rms


HALLUCINATION_PHRASES = ("字幕志愿者", "请不吝点赞", "订阅频道", "感谢观看", "Amara.org", "Subtitles by")


def transcribe_track_mlx_whisper(audio: np.ndarray, model_repo: str, language: Optional[str] = None) -> List[dict]:
    import mlx_whisper

    # Gently boost quiet mic/system tracks so Whisper hears soft speech clearly
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if 0.005 < peak < 0.3:
        audio = np.clip(audio * min(8.0, 0.5 / peak), -1.0, 1.0)

    kwargs = {
        "path_or_hf_repo": model_repo,
        "condition_on_previous_text": False,
    }
    if language and language != "auto":
        kwargs["language"] = language

    res = mlx_whisper.transcribe(audio, **kwargs)
    segs = []
    for s in res.get("segments", []):
        text = (s.get("text") or "").strip()
        if not text:
            continue
        # Filter classic Whisper silence hallucinations
        if s.get("no_speech_prob", 0.0) > 0.85 and len(text) < 40:
            continue
        if any(h in text for h in HALLUCINATION_PHRASES):
            continue
        segs.append({
            "start": float(s.get("start", 0.0)),
            "stop": float(s.get("end", 0.0)),
            "text": text,
        })
    return segs


def transcribe_track_parakeet(wav_path: Path, model_repo: str) -> List[dict]:
    from parakeet_mlx import from_pretrained

    # Ensure Vibe's bundled ffmpeg is visible if system ffmpeg is absent
    vibe_bin = "/Applications/vibe.app/Contents/MacOS"
    if os.path.isdir(vibe_bin) and vibe_bin not in os.environ.get("PATH", ""):
        os.environ["PATH"] = vibe_bin + ":" + os.environ.get("PATH", "")

    model = from_pretrained(model_repo)
    res = model.transcribe(str(wav_path), chunk_duration=120.0, overlap_duration=15.0)
    segs = []
    for sent in getattr(res, "sentences", []) or []:
        text = (getattr(sent, "text", "") or "").strip()
        if not text:
            continue
        segs.append({
            "start": float(getattr(sent, "start", 0.0)),
            "stop": float(getattr(sent, "end", 0.0)),
            "text": text,
        })
    if not segs and getattr(res, "text", "").strip():
        segs.append({"start": 0.0, "stop": 0.0, "text": res.text.strip()})
    return segs


def transcribe_track(wav_path: Path, audio: np.ndarray, engine: str, language: Optional[str] = None) -> List[dict]:
    if engine == "parakeet":
        return transcribe_track_parakeet(wav_path, "mlx-community/parakeet-tdt-0.6b-v2")
    return transcribe_track_mlx_whisper(audio, "mlx-community/whisper-large-v3-turbo", language=language)


def convert_to_wav_16k(src_path: Path, dst_wav: Path) -> None:
    """Convert any audio/video file to 16kHz mono 16-bit PCM WAV using ffmpeg or macOS afconvert."""
    ffmpeg = None
    for cand in [
        "/Applications/vibe.app/Contents/MacOS/ffmpeg",
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
    ]:
        if os.path.isfile(cand):
            ffmpeg = cand
            break
    if ffmpeg:
        res = subprocess.run(
            [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", str(src_path), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(dst_wav)],
            capture_output=True,
            text=True,
        )
        if res.returncode == 0 and dst_wav.is_file() and dst_wav.stat().st_size > 44:
            return
    # Fallback to macOS built-in afconvert (handles m4a, mp3, wav, caf, aac, etc.)
    res = subprocess.run(
        ["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", str(src_path), str(dst_wav)],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0 or not dst_wav.is_file():
        raise RuntimeError(f"Audio conversion failed: {res.stderr.strip()}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Transcribe WhoSpoke recording or imported audio locally with MLX.")
    parser.add_argument("meeting_dir", help="Target folder containing mic.wav/system.wav or destination for imported audio")
    parser.add_argument("--import-file", default="", help="Path to an external audio/video file to import and analyze")
    parser.add_argument("--retranscribe", action="store_true", help="Re-transcribe an existing meeting folder in place")
    parser.add_argument("--language", default="auto", help="Force ASR language code (e.g. 'en', 'zh', 'ja', 'ko') or 'auto'")
    parser.add_argument("--engine", choices=["mlx-whisper", "parakeet"], default="mlx-whisper")
    parser.add_argument("--self-name", default=os.environ.get("WHO_SPOKE_SELF_NAME", "Me"))
    parser.add_argument("--title", default="")
    args = parser.parse_args()

    meeting_dir = Path(args.meeting_dir).expanduser().resolve()
    meeting_dir.mkdir(parents=True, exist_ok=True)
    mic_path = meeting_dir / "mic.wav"
    sys_path = meeting_dir / "system.wav"
    mixed_path = meeting_dir / "audio.wav"
    transcript_path = meeting_dir / "transcript.vibe.json"

    prev_transcript = {}
    prev_speaker_names: Dict[str, str] = {}
    if args.retranscribe and transcript_path.is_file():
        try:
            prev_transcript = json.loads(transcript_path.read_text(encoding="utf-8"))
            if isinstance(prev_transcript.get("speakerNames"), dict):
                prev_speaker_names = {
                    str(k): str(v).strip()
                    for k, v in prev_transcript["speakerNames"].items()
                    if isinstance(v, str) and v.strip()
                }
            # Preserve a backup of the previous transcript before overwriting
            bak_path = meeting_dir / "transcript.vibe.json.bak"
            bak_path.write_text(transcript_path.read_text(encoding="utf-8"), encoding="utf-8")
        except Exception:
            prev_transcript = {}

    def has_enrolled_voiceprints() -> bool:
        vp = DATA_DIR / "voiceprints.json"
        if not vp.is_file():
            return False
        try:
            return len(json.loads(vp.read_text(encoding="utf-8")).get("speakers", {})) > 0
        except Exception:
            return False

    def count_unknown_speakers(t_obj: dict) -> int:
        snames = t_obj.get("speakerNames") or {}
        ids = {s.get("speaker") for s in t_obj.get("segments", []) if s.get("speaker") is not None}
        return sum(1 for sid in ids if not snames.get(str(sid)) or str(snames.get(str(sid))).startswith("Unknown"))

    meeting_label = args.title.strip() or prev_transcript.get("name", "").strip() or meeting_dir.name
    created_at = prev_transcript.get("createdAt") or datetime.now(timezone.utc).isoformat()
    lang_arg = None if args.language.strip().lower() in ("", "auto") else args.language.strip().lower()

    t0 = time.perf_counter()

    # Mode A: Imported external audio file OR mono retranscribe (when mic.wav/system.wav don't exist)
    if args.import_file or (args.retranscribe and not mic_path.is_file() and not sys_path.is_file()):
        if args.import_file:
            src_file = Path(args.import_file).expanduser().resolve()
            if not src_file.is_file():
                update_status("idle", "", "error", f"File not found: {src_file.name}")
                sys.exit(1)
            update_status("processing", meeting_label, "converting", f"Converting {src_file.name}…", progress=15)
            convert_to_wav_16k(src_file, mixed_path)
            orig_name = src_file.name
        else:
            if not mixed_path.is_file():
                update_status("idle", "", "error", "No audio.wav found to re-transcribe")
                sys.exit(1)
            orig_name = prev_transcript.get("originalFile", "")

        audio, _ = load_wav_16k(mixed_path)
        dur_sec = audio.size / 16000.0

        lang_tag = f", {lang_arg}" if lang_arg else ""
        update_status("processing", meeting_label, "transcribing", f"Transcribing ({args.engine}{lang_tag})…", progress=45)
        raw_segs = transcribe_track(mixed_path, audio, args.engine, language=lang_arg) if has_speech_energy(audio) else []
        all_segments = [
            {
                "start": int(round(s["start"] * 100)),
                "stop": int(round(s["stop"] * 100)),
                "text": s["text"],
                "speaker": 0,
            }
            for s in raw_segs
        ]

        transcript = {
            "name": meeting_label,
            "createdAt": created_at,
            "source": prev_transcript.get("source", "who-spoke-import"),
            "originalFile": orig_name,
            "asrEngine": args.engine,
            "language": lang_arg or "auto",
            "dualTrack": False,
            "segments": all_segments,
            "speakerNames": {},
        }
        tmp_t = transcript_path.with_suffix(".json.tmp")
        tmp_t.write_text(json.dumps(transcript, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_t, transcript_path)

        matched_list: List[str] = []
        unknown_cnt = 0
        vp_note = ""
        if all_segments and WHO_SPOKE_BIN.is_file():
            update_status("processing", meeting_label, "diarizing", "Separating speakers & matching voiceprints…", progress=75)
            r1 = subprocess.run(
                [str(WHO_SPOKE_BIN), "recluster", str(meeting_dir), "--apply"],
                check=False,
                capture_output=True,
                text=True,
            )
            if has_enrolled_voiceprints():
                update_status("processing", meeting_label, "identifying", "Exporting named transcript…", progress=92)
                r2 = subprocess.run(
                    [str(WHO_SPOKE_BIN), "identify", str(meeting_dir), "--export-md", "--write-vibe-json"],
                    check=False,
                    capture_output=True,
                    text=True,
                )
                if r2.returncode != 0:
                    vp_note = " (voiceprint match skipped)"
            else:
                vp_note = " (no voiceprints enrolled yet)"
            try:
                updated_t = json.loads(transcript_path.read_text(encoding="utf-8"))
                # Preserve any prior manual speakerNames for matching speaker IDs on retranscribe
                if args.retranscribe and prev_speaker_names:
                    merged_names = {**prev_speaker_names, **(updated_t.get("speakerNames") or {})}
                    updated_t["speakerNames"] = merged_names
                    tmp_t = transcript_path.with_suffix(".json.tmp")
                    tmp_t.write_text(json.dumps(updated_t, ensure_ascii=False, indent=2), encoding="utf-8")
                    os.replace(tmp_t, transcript_path)
                matched_list = sorted(set(v for v in updated_t.get("speakerNames", {}).values() if v))
                unknown_cnt = count_unknown_speakers(updated_t)
            except Exception:
                pass
            if r1.returncode != 0 and not vp_note:
                vp_note = " (diarization warning)"

        elapsed = time.perf_counter() - t0
        summary_text = f"Done in {elapsed:.1f}s ({dur_sec/60:.1f}m, {len(all_segments)} segs){vp_note}"
        update_status(
            "idle",
            "",
            "done",
            summary_text,
            progress=100,
            last_completed={
                "folder": meeting_dir.name,
                "ok": True,
                "matched": matched_list,
                "unknownCount": unknown_cnt,
                "detail": summary_text,
                "completedAt": datetime.now(timezone.utc).isoformat(),
            },
        )
        send_macos_notification("WhoSpoke Audio Import Complete", meeting_label, summary_text)
        print(f"[transcribe_recording] import {meeting_label}: {summary_text}")
        return

    # Mode B: Native dual-track recording (mic.wav + system.wav)
    update_status("processing", meeting_label, "mixing", "Mixing dual-track audio…", progress=15)

    mic_audio, sr_m = load_wav_16k(mic_path)
    sys_audio, sr_s = load_wav_16k(sys_path)
    max_len = max(mic_audio.size, sys_audio.size)
    if max_len == 0:
        update_status("idle", "", "", "Recording was empty")
        sys.stderr.write("No audio recorded in mic.wav or system.wav\n")
        sys.exit(1)

    mix = np.zeros(max_len, dtype=np.float32)
    if mic_audio.size > 0:
        mix[: mic_audio.size] += mic_audio
    if sys_audio.size > 0:
        mix[: sys_audio.size] += sys_audio
    # Soft limit to avoid clipping
    peak = float(np.max(np.abs(mix))) if mix.size else 0.0
    if peak > 0.98:
        mix = np.tanh(mix)
    save_wav_16k(mixed_path, mix, 16000)

    mic_has = has_speech_energy(mic_audio)
    sys_has = has_speech_energy(sys_audio)
    dur_sec = max_len / 16000.0

    all_segments: List[dict] = []
    speaker_names: Dict[str, str] = {}

    if mic_has:
        lang_tag = f", {lang_arg}" if lang_arg else ""
        update_status("processing", meeting_label, "transcribing_mic", f"Transcribing mic ({args.engine}{lang_tag})…", progress=35)
        mic_segs = transcribe_track(mic_path, mic_audio, args.engine, language=lang_arg)
        for s in mic_segs:
            all_segments.append({
                "start": int(round(s["start"] * 100)),
                "stop": int(round(s["stop"] * 100)),
                "text": s["text"],
                "speaker": 0,
            })
        # Only lock speaker 0 = self when system.wav also has audio (true dual-track online meeting).
        # If system.wav is silent (in-person meeting / speakerphone), multiple speakers may be on mic.wav,
        # so we run full diarization + voiceprint identification below.
        if mic_segs and sys_has:
            speaker_names["0"] = args.self_name

    sys_segs: List[dict] = []
    if sys_has:
        lang_tag = f", {lang_arg}" if lang_arg else ""
        update_status("processing", meeting_label, "transcribing_system", f"Transcribing meeting ({args.engine}{lang_tag})…", progress=65)
        sys_segs = transcribe_track(sys_path, sys_audio, args.engine, language=lang_arg)
        for s in sys_segs:
            all_segments.append({
                "start": int(round(s["start"] * 100)),
                "stop": int(round(s["stop"] * 100)),
                "text": s["text"],
                "speaker": 1,
            })

    all_segments.sort(key=lambda x: (x["start"], x["stop"]))

    # Write initial transcript.vibe.json
    transcript = {
        "name": meeting_label,
        "createdAt": created_at,
        "source": "who-spoke-recorder",
        "asrEngine": args.engine,
        "language": lang_arg or "auto",
        "dualTrack": bool(mic_has and sys_has),
        "segments": all_segments,
        "speakerNames": speaker_names,
    }
    tmp_t = transcript_path.with_suffix(".json.tmp")
    tmp_t.write_text(json.dumps(transcript, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_t, transcript_path)

    # Diarize & identify speakers
    vp_note = ""
    unknown_cnt = 0
    if WHO_SPOKE_BIN.is_file() and all_segments:
        if not sys_has and dur_sec >= 20.0:
            # Single-mic recording (in-person or speakerphone): run multi-speaker diarization + voiceprint ID
            update_status("processing", meeting_label, "diarizing", "Separating speakers & matching voiceprints…", progress=78)
            r1 = subprocess.run(
                [str(WHO_SPOKE_BIN), "recluster", str(meeting_dir), "--apply"],
                check=False,
                capture_output=True,
                text=True,
            )
            if has_enrolled_voiceprints():
                update_status("processing", meeting_label, "identifying", "Exporting named transcript…", progress=92)
                r2 = subprocess.run(
                    [str(WHO_SPOKE_BIN), "identify", str(meeting_dir), "--export-md", "--write-vibe-json"],
                    check=False,
                    capture_output=True,
                    text=True,
                )
                if r2.returncode != 0:
                    vp_note = " (voiceprint match skipped)"
            else:
                vp_note = " (no voiceprints enrolled yet)"
            if r1.returncode != 0 and not vp_note:
                vp_note = " (diarization warning)"
        elif sys_segs:
            # Dual-track online meeting: keep speaker 0 = self (mic.wav) and separate all remote speakers on system.wav
            if dur_sec >= 20.0:
                update_status("processing", meeting_label, "diarizing", "Separating remote speakers & matching voiceprints…", progress=78)
                recluster_cmd = [str(WHO_SPOKE_BIN), "recluster", str(meeting_dir), "--apply"]
                if mic_has:
                    recluster_cmd.extend(["--keep-speaker-zero", args.self_name])
                r1 = subprocess.run(recluster_cmd, check=False, capture_output=True, text=True)
                if r1.returncode != 0:
                    vp_note = " (diarization warning)"
            if has_enrolled_voiceprints():
                update_status("processing", meeting_label, "identifying", "Exporting named transcript…", progress=92)
                r2 = subprocess.run(
                    [str(WHO_SPOKE_BIN), "identify", str(meeting_dir), "--export-md", "--write-vibe-json"],
                    check=False,
                    capture_output=True,
                    text=True,
                )
                if r2.returncode != 0 and not vp_note:
                    vp_note = " (voiceprint match skipped)"
            elif not vp_note:
                vp_note = " (no voiceprints enrolled yet)"
        else:
            # Short mic-only clip (<20s): attribute to self and export md
            if not speaker_names:
                transcript["speakerNames"] = {"0": args.self_name}
                tmp_t = transcript_path.with_suffix(".json.tmp")
                tmp_t.write_text(json.dumps(transcript, ensure_ascii=False, indent=2), encoding="utf-8")
                os.replace(tmp_t, transcript_path)
            if has_enrolled_voiceprints():
                subprocess.run(
                    [str(WHO_SPOKE_BIN), "identify", str(meeting_dir), "--export-md"],
                    check=False,
                    capture_output=True,
                    text=True,
                )
        try:
            updated_t = json.loads(transcript_path.read_text(encoding="utf-8"))
            if args.retranscribe and prev_speaker_names:
                merged_names = {**prev_speaker_names, **(updated_t.get("speakerNames") or {})}
                updated_t["speakerNames"] = merged_names
                tmp_t = transcript_path.with_suffix(".json.tmp")
                tmp_t.write_text(json.dumps(updated_t, ensure_ascii=False, indent=2), encoding="utf-8")
                os.replace(tmp_t, transcript_path)
            speaker_names = updated_t.get("speakerNames", speaker_names)
            unknown_cnt = count_unknown_speakers(updated_t)
        except Exception:
            pass

    elapsed = time.perf_counter() - t0
    summary_text = f"Done in {elapsed:.1f}s ({dur_sec/60:.1f}m, {len(all_segments)} segs){vp_note}"
    update_status(
        "idle",
        "",
        "done",
        summary_text,
        progress=100,
        last_completed={
            "folder": meeting_dir.name,
            "ok": True,
            "matched": list(speaker_names.values()),
            "unknownCount": unknown_cnt,
            "detail": summary_text,
            "completedAt": datetime.now(timezone.utc).isoformat(),
        },
    )
    send_macos_notification("WhoSpoke Transcription Complete", meeting_label, summary_text)
    print(f"[transcribe_recording] {meeting_label}: {summary_text}")


if __name__ == "__main__":
    main()
