#!/usr/bin/env python3
"""who-spoke: Local cross-meeting speaker voiceprint enrollment & identification for Vibe recordings."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import sherpa_onnx

ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("WHO_SPOKE_DATA_DIR", str(ROOT_DIR / "data"))).expanduser().resolve()
DEFAULT_MODEL = ROOT_DIR / "models" / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
DEFAULT_SEG_MODEL = ROOT_DIR / "models" / "pyannote-segmentation-3-0" / "model.int8.onnx"
DEFAULT_DB = DATA_DIR / "voiceprints.json"


def _decode_to_pcm16_16k_mono(audio_path: Path) -> Tuple[np.ndarray, int]:
    """Decode non-WAV audio (e.g. .m4a, .mp3) to 16kHz mono float32 using ffmpeg or macOS afconvert."""
    if shutil.which("ffmpeg"):
        res = subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                str(audio_path),
                "-f",
                "s16le",
                "-acodec",
                "pcm_s16le",
                "-ac",
                "1",
                "-ar",
                "16000",
                "pipe:1",
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        audio = np.frombuffer(res.stdout, dtype=np.int16).astype(np.float32) / 32768.0
        return audio, 16000

    if shutil.which("afconvert"):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_wav = Path(tmpdir) / "decoded.wav"
            subprocess.run(
                [
                    "afconvert",
                    "-f",
                    "WAVE",
                    "-d",
                    "LEI16@16000",
                    "-c",
                    "1",
                    str(audio_path),
                    str(tmp_wav),
                ],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            raw = tmp_wav.read_bytes()
        pos = 12
        while pos + 8 <= len(raw):
            cid = raw[pos : pos + 4]
            sz = struct.unpack_from("<I", raw, pos + 4)[0]
            if cid == b"data":
                pcm = raw[pos + 8 : pos + 8 + sz]
                audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
                return audio, 16000
            pos += 8 + sz + (sz & 1)
        raise RuntimeError(f"Failed to locate PCM data chunk after afconvert on {audio_path}")

    raise RuntimeError(f"Cannot decode {audio_path.suffix} without ffmpeg or afconvert")


def load_wav_16k_mono(wav_path: Path) -> Tuple[np.ndarray, int]:
    """Load an audio file (WAV or compressed formats like M4A/MP3) into float32 numpy array in [-1, 1]."""
    if wav_path.suffix.lower() != ".wav":
        return _decode_to_pcm16_16k_mono(wav_path)

    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sample_rate = wf.getframerate()
        sampwidth = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())

    if sampwidth != 2:
        raise ValueError(f"Unsupported sample width: {sampwidth * 8}-bit (expected 16-bit PCM)")

    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    return audio, sample_rate


def load_vibe_dir(vibe_dir: Path) -> Tuple[Path, dict]:
    """Resolve audio file (audio.wav / audio.m4a / ...) and transcript.vibe.json inside a Vibe recording directory."""
    vibe_dir = vibe_dir.expanduser().resolve()
    transcript_path = vibe_dir / "transcript.vibe.json"
    if not transcript_path.exists():
        raise FileNotFoundError(f"Missing transcript.vibe.json in {vibe_dir}")

    audio_path: Optional[Path] = None
    for ext in (".wav", ".m4a", ".mp3", ".flac", ".ogg", ".aac", ".mp4"):
        candidate = vibe_dir / f"audio{ext}"
        if candidate.exists():
            audio_path = candidate
            break
    if audio_path is None:
        raise FileNotFoundError(f"Missing audio file (audio.wav / audio.m4a / ...) in {vibe_dir}")

    with open(transcript_path, "r", encoding="utf-8") as f:
        transcript = json.load(f)
    return audio_path, transcript


def build_extractor(model_path: Path, num_threads: int = 4) -> sherpa_onnx.SpeakerEmbeddingExtractor:
    if not model_path.exists():
        raise FileNotFoundError(f"Voiceprint model not found: {model_path}")
    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(model_path),
        num_threads=num_threads,
        debug=False,
        provider="cpu",
    )
    if not cfg.validate():
        raise RuntimeError(f"Invalid sherpa-onnx extractor config for {model_path}")
    return sherpa_onnx.SpeakerEmbeddingExtractor(cfg)


def merge_speaker_turns(segments: List[dict], max_gap_sec: float = 0.8) -> List[dict]:
    """Merge consecutive segments belonging to the same speaker."""
    turns: List[dict] = []
    for seg in segments:
        spk = seg.get("speaker")
        txt = (seg.get("text") or "").strip()
        start = seg.get("start", 0) / 100.0
        stop = seg.get("stop", 0) / 100.0
        if spk is None or stop <= start:
            continue
        if turns and turns[-1]["speaker"] == spk and (start - turns[-1]["stop"]) <= max_gap_sec:
            turns[-1]["stop"] = max(turns[-1]["stop"], stop)
            if txt:
                turns[-1]["text"] = (turns[-1]["text"] + " " + txt).strip()
        else:
            turns.append({"speaker": spk, "start": start, "stop": stop, "text": txt})
    return turns


def extract_chunks_for_speakers(
    turns: List[dict],
    speaker_ids: List[int],
    min_chunk_sec: float = 1.8,
    target_chunk_sec: float = 8.0,
    max_chunks: int = 18,
) -> List[Tuple[float, float]]:
    """Select clean speech spans for the given speaker ID(s)."""
    spans: List[Tuple[float, float]] = []
    id_set = set(speaker_ids)
    for t in turns:
        if t["speaker"] not in id_set:
            continue
        dur = t["stop"] - t["start"]
        if dur < min_chunk_sec:
            continue
        cur = t["start"]
        while cur < t["stop"]:
            end = min(cur + target_chunk_sec, t["stop"])
            if end - cur >= min_chunk_sec:
                spans.append((cur, end))
            cur = end

    # Fallback: if speaker only has short utterances, relax minimum to 1.0s
    if not spans:
        for t in turns:
            if t["speaker"] in id_set and (t["stop"] - t["start"]) >= 1.0:
                spans.append((t["start"], t["stop"]))

    # Prefer longer, cleaner chunks up to max_chunks
    spans.sort(key=lambda x: x[1] - x[0], reverse=True)
    return spans[:max_chunks]


def compute_speaker_embedding(
    extractor: sherpa_onnx.SpeakerEmbeddingExtractor,
    audio: np.ndarray,
    sample_rate: int,
    spans: List[Tuple[float, float]],
) -> Tuple[np.ndarray, int, float]:
    """Compute a robust L2-normalized mean embedding with outlier rejection."""
    embeddings: List[np.ndarray] = []
    total_sec = 0.0

    for start, stop in spans:
        s_idx = max(0, int(start * sample_rate))
        e_idx = min(len(audio), int(stop * sample_rate))
        clip = audio[s_idx:e_idx]
        if len(clip) < int(0.8 * sample_rate):
            continue
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=sample_rate, waveform=clip)
        stream.input_finished()
        if not extractor.is_ready(stream):
            continue
        emb = np.array(extractor.compute(stream), dtype=np.float32)
        norm = np.linalg.norm(emb)
        if norm > 1e-8:
            embeddings.append(emb / norm)
            total_sec += (e_idx - s_idx) / sample_rate

    if not embeddings:
        raise RuntimeError("Could not extract any valid speaker embeddings from the selected spans.")

    mat = np.stack(embeddings, axis=0)
    # If we have >= 4 chunks, drop the lowest-agreement 20% to suppress diarization bleed
    if len(mat) >= 4:
        prelim = mat.mean(axis=0)
        prelim /= np.linalg.norm(prelim) + 1e-8
        sims = mat @ prelim
        keep_n = max(3, int(round(len(mat) * 0.8)))
        top_idx = np.argsort(sims)[-keep_n:]
        mat = mat[top_idx]

    mean_emb = mat.mean(axis=0)
    mean_emb /= np.linalg.norm(mean_emb) + 1e-8
    return mean_emb, len(mat), round(total_sec, 1)


def load_db(db_path: Path) -> dict:
    if not db_path.exists():
        return {"version": 1, "model": DEFAULT_MODEL.name, "speakers": {}}
    with open(db_path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_db(db_path: Path, db: dict) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with open(db_path, "w", encoding="utf-8") as f:
        json.dump(db, f, ensure_ascii=False, indent=2)


def speaker_centroid(entry: dict) -> np.ndarray:
    samples = [np.array(s["embedding"], dtype=np.float32) for s in entry["samples"]]
    c = np.stack(samples, axis=0).mean(axis=0)
    c /= np.linalg.norm(c) + 1e-8
    return c


def fmt_time(sec: float) -> str:
    s = int(sec)
    return f"{s // 60:02d}:{s % 60:02d}"


def cmd_inspect(args: argparse.Namespace) -> None:
    _, transcript = load_vibe_dir(Path(args.vibe_dir))
    turns = merge_speaker_turns(transcript.get("segments", []))
    by_spk: Dict[int, List[dict]] = {}
    for t in turns:
        by_spk.setdefault(t["speaker"], []).append(t)

    print(f"Recording: {transcript.get('name')} ({len(turns)} merged turns)")
    print("-" * 72)
    for spk in sorted(by_spk):
        spk_turns = by_spk[spk]
        total_sec = sum(t["stop"] - t["start"] for t in spk_turns)
        sample_turns = sorted(spk_turns, key=lambda x: len(x["text"]), reverse=True)[:2]
        print(f"Speaker {spk}: {len(spk_turns)} turns, {total_sec:.1f}s")
        for st in sample_turns:
            snippet = st["text"][:110] + ("..." if len(st["text"]) > 110 else "")
            print(f"  [{fmt_time(st['start'])}] {snippet}")


def cmd_enroll(args: argparse.Namespace) -> None:
    vibe_dir = Path(args.vibe_dir).expanduser().resolve()
    audio_path, transcript = load_vibe_dir(vibe_dir)
    speaker_ids = [int(x.strip()) for x in args.speaker.split(",") if x.strip()]
    turns = merge_speaker_turns(transcript.get("segments", []))
    spans = extract_chunks_for_speakers(turns, speaker_ids)
    if not spans:
        raise RuntimeError(f"No speech segments found for speaker(s) {speaker_ids} in {vibe_dir.name}")

    audio, sr = load_wav_16k_mono(audio_path)
    extractor = build_extractor(Path(args.model))
    emb, used_chunks, total_sec = compute_speaker_embedding(extractor, audio, sr, spans)

    db_path = Path(args.db)
    db = load_db(db_path)
    speakers = db.setdefault("speakers", {})
    entry = speakers.setdefault(args.name, {"samples": []})

    sample = {
        "source": vibe_dir.name,
        "speakerIds": speaker_ids,
        "chunks": used_chunks,
        "durationSec": total_sec,
        "enrolledAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "embedding": [round(float(x), 6) for x in emb.tolist()],
    }
    if args.replace:
        entry["samples"] = [sample]
    else:
        # Replace existing sample from the exact same source if re-enrolling
        entry["samples"] = [s for s in entry["samples"] if s.get("source") != vibe_dir.name]
        entry["samples"].append(sample)

    save_db(db_path, db)
    print(
        f"Enrolled '{args.name}' from {vibe_dir.name} "
        f"(Speaker {speaker_ids}, {used_chunks} chunks, {total_sec}s). "
        f"Total samples for '{args.name}': {len(entry['samples'])}."
    )


def cmd_identify(args: argparse.Namespace) -> None:
    vibe_dir = Path(args.vibe_dir).expanduser().resolve()
    audio_path, transcript = load_vibe_dir(vibe_dir)
    db = load_db(Path(args.db))
    enrolled = db.get("speakers", {})
    if not enrolled:
        raise RuntimeError("Voiceprint database is empty. Run `enroll` first.")

    turns = merge_speaker_turns(transcript.get("segments", []))
    speaker_ids = sorted({t["speaker"] for t in turns})
    audio, sr = load_wav_16k_mono(audio_path)
    extractor = build_extractor(Path(args.model))

    centroids = {name: speaker_centroid(entry) for name, entry in enrolled.items()}
    mapping: Dict[int, str] = {}
    matched_names: Dict[str, str] = {}

    print(f"Identifying speakers in: {vibe_dir.name} (threshold={args.threshold:.2f})")
    print("-" * 78)
    unknown_idx = 1
    for spk in speaker_ids:
        spk_turns = [t for t in turns if t["speaker"] == spk]
        spk_dur = sum(t["stop"] - t["start"] for t in spk_turns)
        spans = extract_chunks_for_speakers(turns, [spk])
        if not spans:
            label = f"Unknown_{unknown_idx}"
            unknown_idx += 1
            mapping[spk] = label
            print(f"Speaker {spk} ({spk_dur:5.1f}s) -> {label:14s} (too short to score)")
            continue

        emb, used_chunks, _ = compute_speaker_embedding(extractor, audio, sr, spans)
        scores = sorted(
            ((name, float(emb @ c)) for name, c in centroids.items()),
            key=lambda x: x[1],
            reverse=True,
        )
        best_name, best_score = scores[0]
        if best_score >= args.threshold:
            mapping[spk] = best_name
            matched_names[str(spk)] = best_name
            status = f"{best_name} ({best_score:.3f})"
        else:
            label = f"Unknown_{unknown_idx}"
            unknown_idx += 1
            mapping[spk] = label
            status = f"{label} (best: {best_name} {best_score:.3f})"

        score_str = ", ".join(f"{n}:{s:.3f}" for n, s in scores[:4])
        print(f"Speaker {spk} ({spk_dur:5.1f}s, {used_chunks:2d} chunks) -> {status:28s} | {score_str}")

    if args.write_vibe_json and matched_names:
        transcript_path = vibe_dir / "transcript.vibe.json"
        raw_existing = transcript.get("speakerNames")
        existing: Dict[str, str] = {}
        if isinstance(raw_existing, dict):
            for k, v in raw_existing.items():
                if isinstance(v, str) and v.strip():
                    existing[str(k)] = v.strip()

        if args.overwrite_names:
            merged = {**existing, **matched_names}
        else:
            # Preserve any names the user already set manually inside Vibe
            merged = {**matched_names, **existing}

        if merged != existing:
            transcript["speakerNames"] = merged
            tmp_path = transcript_path.with_suffix(".json.tmp")
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(transcript, f, ensure_ascii=False, indent=2)
            os.replace(tmp_path, transcript_path)
            print(f"Updated speakerNames in -> {transcript_path} ({merged})")
        else:
            print(f"speakerNames already up-to-date in -> {transcript_path}")

    if args.export_md:
        out_path = vibe_dir / "transcript_named.md"
        # Merge consecutive turns that resolved to the same person name
        merged_named: List[dict] = []
        for t in turns:
            name = mapping.get(t["speaker"], f"Speaker {t['speaker']}")
            if not t["text"]:
                continue
            if merged_named and merged_named[-1]["name"] == name:
                merged_named[-1]["text"] += " " + t["text"]
            else:
                merged_named.append({"start": t["start"], "name": name, "text": t["text"]})

        md_lines = [
            f"# {transcript.get('name', vibe_dir.name)}",
            "",
            f"- **Speaker mapping**: " + ", ".join(f"`Speaker {k} → {v}`" for k, v in mapping.items()),
            "",
            "---",
            "",
        ]
        for item in merged_named:
            md_lines.append(f"- **[{fmt_time(item['start'])}] {item['name']}**: {item['text']}")
        out_path.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
        print(f"\nExported named transcript -> {out_path}")


def cmd_list(args: argparse.Namespace) -> None:
    db = load_db(Path(args.db))
    speakers = db.get("speakers", {})
    if not speakers:
        print("No speakers enrolled yet.")
        return
    print(f"Enrolled speakers ({len(speakers)}) in {args.db}:")
    for name, entry in sorted(speakers.items()):
        samples = entry.get("samples", [])
        sources = ", ".join(f"{s['source']}({s['durationSec']}s)" for s in samples)
        print(f"  - {name}: {len(samples)} sample(s) [{sources}]")


def cmd_remove(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    db = load_db(db_path)
    if args.name in db.get("speakers", {}):
        del db["speakers"][args.name]
        save_db(db_path, db)
        print(f"Removed '{args.name}' from {db_path}.")
    else:
        print(f"Speaker '{args.name}' not found.")


def _merge_speaker_entries(db: dict, source_names: List[str], target_name: str) -> int:
    speakers = db.setdefault("speakers", {})
    target_entry = speakers.setdefault(target_name, {"samples": []})
    existing_sources = {s.get("source") for s in target_entry["samples"]}
    added = 0
    for src in source_names:
        src = src.strip()
        if not src or src == target_name or src not in speakers:
            continue
        for s in speakers[src].get("samples", []):
            if s.get("source") not in existing_sources:
                target_entry["samples"].append(s)
                existing_sources.add(s.get("source"))
                added += 1
        del speakers[src]
    return added


def cmd_rename(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    db = load_db(db_path)
    speakers = db.get("speakers", {})
    old_name = args.old_name.strip()
    new_name = args.new_name.strip()
    if old_name not in speakers:
        print(f"Speaker '{old_name}' not found.")
        return
    if not new_name or old_name == new_name:
        print("New name must be non-empty and different from old name.")
        return
    existed = new_name in speakers
    _merge_speaker_entries(db, [old_name], new_name)
    save_db(db_path, db)
    action = "Merged" if existed else "Renamed"
    print(f"{action} '{old_name}' -> '{new_name}' (total samples: {len(db['speakers'][new_name]['samples'])}).")


def cmd_merge(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    db = load_db(db_path)
    sources = [s.strip() for s in args.sources.split(",") if s.strip()]
    target = args.target.strip()
    missing = [s for s in sources if s not in db.get("speakers", {})]
    if missing:
        print(f"Speaker(s) not found: {', '.join(missing)}")
        return
    added = _merge_speaker_entries(db, sources, target)
    save_db(db_path, db)
    print(
        f"Merged {sources} into '{target}' (+{added} sample(s), "
        f"total: {len(db['speakers'][target]['samples'])})."
    )


def cmd_play(args: argparse.Namespace) -> None:
    db = load_db(Path(args.db))
    entry = db.get("speakers", {}).get(args.name)
    if not entry or not entry.get("samples"):
        print(f"Speaker '{args.name}' not found or has no samples.")
        return
    vibe_root = Path(args.vibe_root).expanduser().resolve()
    player = shutil.which("afplay") or shutil.which("ffplay")
    if not player:
        raise RuntimeError("No audio player found (expected afplay on macOS or ffplay)")

    sample = entry["samples"][0]
    rec_dir = vibe_root / sample["source"]
    if not rec_dir.is_dir():
        raise FileNotFoundError(f"Recording folder not found: {rec_dir}")

    audio_path, transcript = load_vibe_dir(rec_dir)
    turns = merge_speaker_turns(transcript.get("segments", []))
    spans = extract_chunks_for_speakers(turns, sample["speakerIds"])
    if not spans:
        raise RuntimeError(f"No playable speech spans found for '{args.name}' in {rec_dir.name}")

    start, stop = spans[0]
    stop = min(stop, start + args.sec)
    audio, sr = load_wav_16k_mono(audio_path)
    clip = audio[int(start * sr) : int(stop * sr)]
    pcm = (np.clip(clip, -1.0, 1.0) * 32767.0).astype(np.int16)

    with tempfile.TemporaryDirectory() as tmpdir:
        wav_file = Path(tmpdir) / "preview.wav"
        with wave.open(str(wav_file), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(pcm.tobytes())
        print(f"Playing '{args.name}' sample from {rec_dir.name} [{fmt_time(start)} - {fmt_time(stop)}] ({stop - start:.1f}s)...")
        cmd = [player, str(wav_file)] if Path(player).name == "afplay" else [player, "-nodisp", "-autoexit", str(wav_file)]
        subprocess.run(cmd, check=True)


def cmd_clip(args: argparse.Namespace) -> None:
    """Extract concatenated clean 16kHz mono WAV preview audio (up to --sec) for given speaker ID(s)."""
    rec_dir = Path(args.vibe_dir).expanduser().resolve()
    audio_path, transcript = load_vibe_dir(rec_dir)
    speaker_ids = [int(x.strip()) for x in args.speaker.split(",") if x.strip()]
    turns = merge_speaker_turns(transcript.get("segments", []))
    id_set = set(speaker_ids)
    cand = [t for t in turns if t["speaker"] in id_set and t["stop"] > t["start"]]
    if not cand:
        raise RuntimeError(f"No speech segments found for speaker(s) {speaker_ids}")

    # Prefer longer, cleaner turns first, concatenating up to args.sec with brief 0.25s silence gaps
    cand.sort(key=lambda t: t["stop"] - t["start"], reverse=True)
    audio, sr = load_wav_16k_mono(audio_path)
    max_samples = int(args.sec * sr)
    gap = np.zeros(int(0.25 * sr), dtype=np.float32)
    pieces: List[np.ndarray] = []
    collected = 0
    for t in cand:
        i0 = max(0, int(t["start"] * sr))
        i1 = min(len(audio), int(t["stop"] * sr))
        if i1 <= i0:
            continue
        remain = max_samples - collected
        if remain <= 0:
            break
        seg_audio = audio[i0 : min(i1, i0 + remain)]
        if pieces:
            pieces.append(gap)
            collected += len(gap)
        pieces.append(seg_audio)
        collected += len(seg_audio)

    merged_audio = np.concatenate(pieces) if pieces else np.zeros(sr, dtype=np.float32)
    pcm = (np.clip(merged_audio, -1.0, 1.0) * 32767.0).astype(np.int16)

    out_path = Path(args.out).expanduser().resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(out_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    print(str(out_path))


def cmd_sync(args: argparse.Namespace) -> None:
    local_path = Path(args.db).expanduser().resolve()
    vibe_app_db = Path(args.vibe_db).expanduser().resolve()

    local_db = load_db(local_path)
    other_db = load_db(vibe_app_db) if vibe_app_db.is_file() else {"version": 1, "speakers": {}}

    merged: Dict[str, dict] = {"version": 1, "speakers": {}}
    all_names = sorted(set(local_db.get("speakers", {})) | set(other_db.get("speakers", {})))
    for name in all_names:
        by_source: Dict[str, dict] = {}
        for db in (local_db, other_db):
            for s in db.get("speakers", {}).get(name, {}).get("samples", []):
                src = s.get("source", "")
                prev = by_source.get(src)
                if prev is None or s.get("enrolledAt", "") > prev.get("enrolledAt", ""):
                    by_source[src] = s
        if by_source:
            merged["speakers"][name] = {"samples": list(by_source.values())}

    save_db(local_path, merged)
    if vibe_app_db.parent.is_dir():
        save_db(vibe_app_db, merged)
        print(f"Synced {len(merged['speakers'])} speaker(s) <-> {vibe_app_db}")
    else:
        print(f"Saved {len(merged['speakers'])} speaker(s) to {local_path}")

    if args.push:
        rel = os.path.relpath(local_path, ROOT_DIR)
        status = subprocess.run(["git", "-C", str(ROOT_DIR), "status", "--porcelain", rel], capture_output=True, text=True)
        if status.stdout.strip():
            subprocess.run(["git", "-C", str(ROOT_DIR), "add", rel], check=True)
            subprocess.run(["git", "-C", str(ROOT_DIR), "commit", "-m", "Sync voiceprints database"], check=True)
            subprocess.run(["git", "-C", str(ROOT_DIR), "push", "origin", "main"], check=True)
            print("Pushed updated voiceprints.json to origin/main.")
        else:
            print("No voiceprint changes to push.")


def _parse_default_vibe_dir_name(name: str) -> Optional[str]:
    """Match Vibe default folder names like 'Record-2026-12-18 12-31-17-20261218-123117' or 'File-...-20261218-102837'."""
    import re

    m = re.match(r"^(?:Record|File)-.*-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}$", name)
    if not m:
        return None
    y, mo, d, hh, mm = m.groups()
    return f"{y}-{mo}-{d}_{hh}{mm}"


def _sanitize_folder_token(text: str) -> str:
    import re

    # Keep first word for multi-word English names to keep folder names compact (e.g. 'Alice Smith' -> 'Alice')
    token = text.strip().split()[0] if text.strip() else ""
    return re.sub(r"[^\w\u4e00-\u9fff-]+", "", token)


def cmd_organize(args: argparse.Namespace) -> None:
    vibe_root = Path(args.vibe_root).expanduser().resolve()
    if not vibe_root.is_dir():
        raise FileNotFoundError(f"Vibe folder not found: {vibe_root}")

    db_path = Path(args.db)
    db = load_db(db_path)
    state_path = ROOT_DIR / "data" / "watch_state.json"
    watch_state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {}
    db_changed = False
    state_changed = False
    planned = 0

    for entry in sorted(vibe_root.iterdir(), key=lambda p: p.name):
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        date_prefix = _parse_default_vibe_dir_name(entry.name)
        if not date_prefix:
            continue
        transcript_path = entry / "transcript.vibe.json"
        if not transcript_path.is_file():
            continue
        transcript = json.loads(transcript_path.read_text(encoding="utf-8"))
        speaker_names = transcript.get("speakerNames") or {}
        if not isinstance(speaker_names, dict) or not speaker_names:
            continue

        # Order participants by total speaking duration descending, excluding Unknown_*
        dur_by_name: Dict[str, float] = {}
        for seg in transcript.get("segments", []):
            spk = seg.get("speaker")
            if spk is None:
                continue
            label = speaker_names.get(str(spk))
            if not isinstance(label, str) or not label.strip() or label.startswith("Unknown"):
                continue
            dur = max(0.0, (seg.get("stop", 0) - seg.get("start", 0)) / 100.0)
            dur_by_name[label.strip()] = dur_by_name.get(label.strip(), 0.0) + dur

        if not dur_by_name:
            continue
        ordered = [n for n, _ in sorted(dur_by_name.items(), key=lambda kv: kv[1], reverse=True)]
        # Deduplicate sanitized tokens, max 4 names
        tokens: List[str] = []
        for n in ordered:
            tok = _sanitize_folder_token(n)
            if tok and tok not in tokens:
                tokens.append(tok)
            if len(tokens) >= 4:
                break
        if not tokens:
            continue

        new_name = f"{date_prefix}_{'-'.join(tokens)}"
        target = vibe_root / new_name
        if target == entry:
            continue
        if target.exists():
            # Append suffix if collision
            suffix = 2
            while (vibe_root / f"{new_name}_{suffix}").exists():
                suffix += 1
            new_name = f"{new_name}_{suffix}"
            target = vibe_root / new_name

        planned += 1
        old_name = entry.name
        if not args.apply:
            print(f"[dry-run] {old_name}  ->  {new_name}")
            continue

        old_key = str(entry.resolve())
        entry.rename(target)
        new_key = str(target.resolve())

        # Update transcript.vibe.json display name
        new_t_path = target / "transcript.vibe.json"
        transcript["name"] = new_name
        tmp_path = new_t_path.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(transcript, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, new_t_path)

        # Keep watch_state.json in sync so watcher won't re-process renamed dir
        if old_key in watch_state:
            rec = watch_state.pop(old_key)
            if isinstance(rec, dict) and isinstance(rec.get("fingerprint"), dict):
                st = new_t_path.stat()
                rec["fingerprint"]["transcript_mtime_ns"] = st.st_mtime_ns
                rec["fingerprint"]["transcript_size"] = st.st_size
            watch_state[new_key] = rec
            state_changed = True

        # Keep voiceprints.json source references in sync
        for spk_entry in db.get("speakers", {}).values():
            for sample in spk_entry.get("samples", []):
                if sample.get("source") == old_name:
                    sample["source"] = new_name
                    db_changed = True

        print(f"Renamed: {old_name}  ->  {new_name}")

    if args.apply:
        if db_changed:
            save_db(db_path, db)
        if state_changed:
            tmp_s = state_path.with_suffix(".json.tmp")
            tmp_s.write_text(json.dumps(watch_state, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp_s, state_path)
    elif planned == 0:
        print("No default-named Vibe folders with identified speakers to organize.")
    else:
        print(f"\nFound {planned} folder(s). Re-run with --apply to rename.")


def cmd_recluster(args: argparse.Namespace) -> None:
    """Re-diarize a Vibe recording with unlimited speakers (pyannote-segmentation + 3D-Speaker clustering)."""
    import time

    vibe_dir = Path(args.vibe_dir).expanduser().resolve()
    audio_path, transcript = load_vibe_dir(vibe_dir)
    seg_model = Path(args.seg_model).expanduser().resolve()
    if not seg_model.is_file():
        alt = seg_model.parent / "model.onnx"
        if alt.is_file():
            seg_model = alt
        else:
            raise FileNotFoundError(f"Segmentation model not found: {seg_model}")

    emb_model = Path(args.model).expanduser().resolve()
    if not emb_model.is_file():
        raise FileNotFoundError(f"Voiceprint model not found: {emb_model}")

    keep_zero = getattr(args, "keep_speaker_zero", "").strip()
    if keep_zero and (vibe_dir / "system.wav").is_file():
        audio_path = vibe_dir / "system.wav"

    audio, sr = load_wav_16k_mono(audio_path)
    dur_min = len(audio) / sr / 60.0
    print(
        f"Re-diarizing {vibe_dir.name} ({dur_min:.1f}min) "
        f"with num_speakers={args.num_speakers}, cluster_threshold={args.cluster_threshold:.2f}..."
    )

    cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(seg_model)),
            num_threads=4,
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(emb_model), num_threads=4),
        clustering=sherpa_onnx.FastClusteringConfig(
            num_clusters=args.num_speakers,
            threshold=args.cluster_threshold,
        ),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    sd = sherpa_onnx.OfflineSpeakerDiarization(cfg)
    t0 = time.perf_counter()
    diar_segs = sd.process(audio).sort_by_start_time()
    elapsed = time.perf_counter() - t0

    raw_clusters = sorted({s.speaker for s in diar_segs})
    print(f"Diarization finished in {elapsed:.2f}s -> {len(raw_clusters)} raw cluster(s).")

    # Match each cluster against voiceprints.json and auto-merge clusters resolving to the same person
    db = load_db(Path(args.db))
    enrolled = db.get("speakers", {})
    centroids = {name: speaker_centroid(entry) for name, entry in enrolled.items()}
    extractor = build_extractor(emb_model) if centroids else None

    turns_for_emb = [{"speaker": s.speaker, "start": s.start, "stop": s.end, "text": "x"} for s in diar_segs]
    cluster_to_name: Dict[int, Optional[str]] = {}
    cluster_to_final_id: Dict[int, int] = {}
    name_to_final_id: Dict[str, int] = {}
    final_names: Dict[str, str] = {}
    next_id = 0
    if keep_zero:
        final_names["0"] = keep_zero
        name_to_final_id[keep_zero] = 0
        next_id = 1

    for cid in raw_clusters:
        total_s = sum(s.end - s.start for s in diar_segs if s.speaker == cid)
        matched_name: Optional[str] = None
        best_info = ""
        if extractor and centroids:
            spans = extract_chunks_for_speakers(turns_for_emb, [cid])
            if spans:
                emb, chunks, _ = compute_speaker_embedding(extractor, audio, sr, spans)
                scores = sorted(((n, float(emb @ c)) for n, c in centroids.items()), key=lambda x: x[1], reverse=True)
                best_n, best_s = scores[0]
                if best_s >= args.threshold:
                    matched_name = best_n
                    best_info = f"{best_n} ({best_s:.3f}, {chunks} chunks)"
                else:
                    best_info = f"Unknown (best: {best_n} {best_s:.3f})"
            else:
                best_info = "Unknown (too short)"

        if matched_name and matched_name in name_to_final_id:
            fid = name_to_final_id[matched_name]
        else:
            fid = next_id
            next_id += 1
            if matched_name:
                name_to_final_id[matched_name] = fid
                final_names[str(fid)] = matched_name

        cluster_to_name[cid] = matched_name
        cluster_to_final_id[cid] = fid
        print(f"  Cluster {cid:2d} ({total_s:5.1f}s) -> Speaker {fid} | {best_info}")

    if not args.apply:
        print("\n[dry-run] Re-run with --apply to write updated speakers into transcript.vibe.json and transcript_named.md.")
        return

    # Align Vibe transcript segments with diarization spans by maximum overlap
    diar_spans = [(s.start, s.end, cluster_to_final_id[s.speaker]) for s in diar_segs]
    updated_segments = []
    for seg in transcript.get("segments", []):
        if keep_zero and seg.get("speaker") == 0:
            updated_segments.append(dict(seg))
            continue
        s0 = seg.get("start", 0) / 100.0
        s1 = seg.get("stop", 0) / 100.0
        overlap_by_spk: Dict[int, float] = {}
        for d0, d1, fid in diar_spans:
            if d1 <= s0:
                continue
            if d0 >= s1:
                break
            ov = min(s1, d1) - max(s0, d0)
            if ov > 0:
                overlap_by_spk[fid] = overlap_by_spk.get(fid, 0.0) + ov
        new_seg = dict(seg)
        if overlap_by_spk:
            new_seg["speaker"] = max(overlap_by_spk.items(), key=lambda kv: kv[1])[0]
        updated_segments.append(new_seg)

    transcript_path = vibe_dir / "transcript.vibe.json"
    bak_path = vibe_dir / "transcript.vibe.json.bak"
    if not bak_path.exists():
        shutil.copy2(transcript_path, bak_path)

    transcript["segments"] = updated_segments
    transcript["speakerNames"] = final_names
    tmp_path = transcript_path.with_suffix(".json.tmp")
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(transcript, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, transcript_path)
    print(f"\nUpdated transcript -> {transcript_path} (backup at {bak_path.name})")

    # Export updated transcript_named.md
    turns = merge_speaker_turns(updated_segments)
    merged_named: List[dict] = []
    for t in turns:
        spk = t["speaker"]
        name = final_names.get(str(spk), f"Unknown_{spk + 1}")
        if not t["text"]:
            continue
        if merged_named and merged_named[-1]["name"] == name:
            merged_named[-1]["text"] += " " + t["text"]
        else:
            merged_named.append({"start": t["start"], "name": name, "text": t["text"]})

    md_lines = [
        f"# {transcript.get('name', vibe_dir.name)}",
        "",
        "- **Speaker mapping**: "
        + ", ".join(f"`Speaker {k} → {v}`" for k, v in sorted(final_names.items(), key=lambda kv: int(kv[0]))),
        "",
        "---",
        "",
    ]
    for item in merged_named:
        md_lines.append(f"- **[{fmt_time(item['start'])}] {item['name']}**: {item['text']}")
    out_md = vibe_dir / "transcript_named.md"
    out_md.write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    print(f"Exported named transcript -> {out_md}")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="who-spoke", description="Local voiceprint ID for Vibe recordings")
    p.add_argument("--model", default=str(DEFAULT_MODEL), help="Path to sherpa-onnx speaker embedding ONNX model")
    p.add_argument("--db", default=str(DEFAULT_DB), help="Path to local voiceprints.json")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("inspect", help="Inspect speakers and sample utterances in a Vibe recording folder")
    sp.add_argument("vibe_dir", help="Path to Vibe recording directory")
    sp.set_defaults(func=cmd_inspect)

    sp = sub.add_parser("enroll", help="Enroll a speaker voiceprint from a Vibe recording folder")
    sp.add_argument("vibe_dir", help="Path to Vibe recording directory")
    sp.add_argument("--speaker", required=True, help="Speaker ID(s), comma-separated (e.g. '1' or '0,2')")
    sp.add_argument("--name", required=True, help="Person's name (e.g. 'Alice', 'Bob')")
    sp.add_argument("--replace", action="store_true", help="Replace previous samples for this person")
    sp.set_defaults(func=cmd_enroll)

    sp = sub.add_parser("identify", help="Identify speakers in a Vibe recording folder")
    sp.add_argument("vibe_dir", help="Path to Vibe recording directory")
    sp.add_argument("--threshold", type=float, default=0.52, help="Cosine similarity threshold (default: 0.52)")
    sp.add_argument("--export-md", action="store_true", help="Write transcript_named.md into the Vibe folder")
    sp.add_argument(
        "--write-vibe-json",
        action="store_true",
        help="Write matched speakerNames directly into transcript.vibe.json (preserves existing manual names)",
    )
    sp.add_argument(
        "--overwrite-names",
        action="store_true",
        help="With --write-vibe-json, overwrite existing speakerNames in transcript.vibe.json",
    )
    sp.set_defaults(func=cmd_identify)

    sp = sub.add_parser("list", help="List enrolled speakers")
    sp.set_defaults(func=cmd_list)

    sp = sub.add_parser("remove", help="Remove an enrolled speaker")
    sp.add_argument("name", help="Person's name to remove")
    sp.set_defaults(func=cmd_remove)

    sp = sub.add_parser("rename", help="Rename an enrolled speaker (merges if target name exists)")
    sp.add_argument("old_name", help="Current speaker name")
    sp.add_argument("new_name", help="New speaker name")
    sp.set_defaults(func=cmd_rename)

    sp = sub.add_parser("merge", help="Merge one or more speakers into a target speaker")
    sp.add_argument("sources", help="Source speaker name(s), comma-separated")
    sp.add_argument("target", help="Target speaker name")
    sp.set_defaults(func=cmd_merge)

    sp = sub.add_parser("play", help="Play a short voice sample clip for an enrolled speaker")
    sp.add_argument("name", help="Speaker name to preview")
    sp.add_argument("--vibe-root", default=os.environ.get("WHO_SPOKE_RECORDINGS_DIR", str(Path.home() / "Documents" / "WhoSpoke")), help="Recordings root folder")
    sp.add_argument("--sec", type=float, default=5.0, help="Preview length in seconds (default: 5.0)")
    sp.set_defaults(func=cmd_play)

    sp = sub.add_parser("clip", help="Export a short 16kHz mono WAV sample clip for speaker ID(s)")
    sp.add_argument("vibe_dir", help="Path to Vibe recording directory")
    sp.add_argument("--speaker", required=True, help="Speaker ID(s), comma-separated")
    sp.add_argument("--out", required=True, help="Output WAV file path")
    sp.add_argument("--sec", type=float, default=5.0, help="Clip length in seconds (default: 5.0)")
    sp.set_defaults(func=cmd_clip)

    sp = sub.add_parser("sync", help="Bidirectionally sync voiceprints.json with Vibe App Support (and optionally git push)")
    sp.add_argument(
        "--vibe-db",
        default=str(Path.home() / "Library" / "Application Support" / "github.com.thewh1teagle.vibe" / "voiceprints.json"),
        help="Path to Vibe App Support voiceprints.json",
    )
    sp.add_argument("--push", action="store_true", help="Commit and push updated voiceprints.json to origin/main")
    sp.set_defaults(func=cmd_sync)

    sp = sub.add_parser("organize", help="Rename default Vibe recording folders using identified participants")
    sp.add_argument("vibe_root", nargs="?", default=os.environ.get("WHO_SPOKE_RECORDINGS_DIR", str(Path.home() / "Documents" / "WhoSpoke")), help="Recordings root folder")
    sp.add_argument("--apply", action="store_true", help="Actually rename folders (default is dry-run preview)")
    sp.set_defaults(func=cmd_organize)

    sp = sub.add_parser(
        "recluster",
        help="Re-diarize a recording with unlimited speakers (pyannote-segmentation + 3D-Speaker clustering)",
    )
    sp.add_argument("vibe_dir", help="Path to Vibe recording directory")
    sp.add_argument("--seg-model", default=str(DEFAULT_SEG_MODEL), help="Path to pyannote-segmentation ONNX model")
    sp.add_argument("--num-speakers", type=int, default=-1, help="Known speaker count, or -1 for auto (default: -1)")
    sp.add_argument("--cluster-threshold", type=float, default=0.85, help="Clustering distance threshold (default: 0.85)")
    sp.add_argument("--threshold", type=float, default=0.52, help="Voiceprint cosine similarity threshold (default: 0.52)")
    sp.add_argument(
        "--keep-speaker-zero",
        default="",
        help="Preserve speaker 0 (e.g. 'Me' from mic.wav) and only re-diarize remote system.wav speakers as 1, 2, ...",
    )
    sp.add_argument("--apply", action="store_true", help="Write updated speakers & speakerNames (default is dry-run)")
    sp.set_defaults(func=cmd_recluster)

    return p


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
