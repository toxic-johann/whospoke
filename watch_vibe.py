#!/usr/bin/env python3
"""watch_vibe.py: Auto-identify speakers and export transcript_named.md when new Vibe recordings appear.

Loop-prevention guarantees:
1. Only fingerprints input files (transcript.vibe.json + audio.*); never watches transcript_named.md.
2. Persists processed fingerprints in data/watch_state.json (including failed attempts) so neither
   restarts nor errors can cause repeated re-runs.
3. On first start with no state, folders whose transcript_named.md is already newer than the input
   files are adopted into state without re-running.
4. Debounces newly detected/updated files until their size & mtime stabilize and transcript.vibe.json
   is valid JSON with segments.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import plistlib
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("WHO_SPOKE_DATA_DIR", str(ROOT_DIR / "data"))).expanduser().resolve()
DEFAULT_WATCH_DIR = Path(os.environ.get("WHO_SPOKE_RECORDINGS_DIR", str(Path.home() / "Documents" / "WhoSpoke"))).expanduser()
DEFAULT_STATE_FILE = DATA_DIR / "watch_state.json"
DEFAULT_STATUS_FILE = DATA_DIR / "watch_status.json"
DEFAULT_DB = DATA_DIR / "voiceprints.json"
AUDIO_EXTS = (".wav", ".m4a", ".mp3", ".flac", ".ogg", ".aac", ".mp4")

LAUNCHD_LABEL = "com.who-spoke.watch"
LAUNCHD_PLIST = Path.home() / "Library" / "LaunchAgents" / f"{LAUNCHD_LABEL}.plist"
LAUNCHD_LOG = Path.home() / "Library" / "Logs" / "who-spoke-watch.log"


def ts() -> str:
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(msg: str) -> None:
    print(f"[{ts()}] {msg}", flush=True)


def find_audio_file(vibe_dir: Path) -> Optional[Path]:
    for ext in AUDIO_EXTS:
        candidate = vibe_dir / f"audio{ext}"
        if candidate.is_file():
            return candidate
    return None


def compute_fingerprint(
    vibe_dir: Path, db_path: Optional[Path] = None, include_db: bool = False
) -> Optional[dict]:
    transcript = vibe_dir / "transcript.vibe.json"
    audio = find_audio_file(vibe_dir)
    if not transcript.is_file() or audio is None:
        return None
    try:
        t_st = transcript.stat()
        a_st = audio.stat()
    except OSError:
        return None
    if t_st.st_size == 0 or a_st.st_size == 0:
        return None

    fp = {
        "transcript_mtime_ns": t_st.st_mtime_ns,
        "transcript_size": t_st.st_size,
        "audio_name": audio.name,
        "audio_mtime_ns": a_st.st_mtime_ns,
        "audio_size": a_st.st_size,
    }
    if include_db and db_path and db_path.is_file():
        try:
            d_st = db_path.stat()
            fp["db_mtime_ns"] = d_st.st_mtime_ns
            fp["db_size"] = d_st.st_size
        except OSError:
            pass
    return fp


def is_transcript_ready(transcript_path: Path) -> bool:
    try:
        with open(transcript_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        segments = data.get("segments")
        return isinstance(segments, list) and len(segments) > 0
    except Exception:
        return False


def load_state(state_path: Path) -> Dict[str, dict]:
    if not state_path.is_file():
        return {}
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_state(state_path: Path, state: Dict[str, dict]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_path.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, state_path)


def already_exported_and_fresh(vibe_dir: Path, fp: dict) -> bool:
    out_md = vibe_dir / "transcript_named.md"
    if not out_md.is_file():
        return False
    try:
        out_mtime = out_md.stat().st_mtime_ns
    except OSError:
        return False
    latest_input = max(fp["transcript_mtime_ns"], fp["audio_mtime_ns"])
    if "db_mtime_ns" in fp:
        latest_input = max(latest_input, fp["db_mtime_ns"])
    return out_mtime >= latest_input


def notify_macos(title: str, subtitle: str, body: str, sound: bool = False) -> None:
    """Send a native macOS Notification Center alert via osascript (best-effort)."""
    if sys.platform != "darwin":
        return
    def esc(s: str) -> str:
        return s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    script = f'display notification "{esc(body)}" with title "{esc(title)}" subtitle "{esc(subtitle)}"'
    if sound:
        script += ' sound name "Glass"'
    try:
        subprocess.Popen(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def write_status(
    status_path: Path,
    state_name: str,
    current_folder: Optional[str] = None,
    progress: int = 0,
    message: str = "",
    last_result: Optional[dict] = None,
) -> None:
    prev = {}
    if status_path.is_file():
        try:
            prev = json.loads(status_path.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    payload = {
        "state": state_name,
        "currentFolder": current_folder,
        "progress": progress,
        "message": message,
        "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "lastResult": last_result if last_result is not None else prev.get("lastResult"),
    }
    try:
        status_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = status_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, status_path)
    except Exception:
        pass


def parse_identify_output(stdout: str) -> Tuple[list, int]:
    """Extract matched speaker names and unknown count from who_spoke.py identify stdout."""
    matched = []
    unknown_count = 0
    for line in stdout.splitlines():
        if not line.startswith("Speaker ") or "->" not in line:
            continue
        rhs = line.split("->", 1)[1].strip()
        label = rhs.split("(", 1)[0].strip()
        if label.startswith("Unknown"):
            unknown_count += 1
        elif label and label not in matched:
            matched.append(label)
    return matched, unknown_count


def run_identify(vibe_dir: Path, threshold: float, db_path: Path) -> Tuple[bool, list, int]:
    cmd = [
        str(ROOT_DIR / ".venv" / "bin" / "python"),
        str(ROOT_DIR / "who_spoke.py"),
        "--db",
        str(db_path),
        "identify",
        str(vibe_dir),
        "--threshold",
        str(threshold),
        "--export-md",
        "--write-vibe-json",
    ]
    log(f"Processing: {vibe_dir.name}")
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.stdout:
        for line in res.stdout.strip().splitlines():
            log(f"  | {line}")
    if res.returncode != 0:
        log(f"ERROR processing {vibe_dir.name} (exit={res.returncode}): {res.stderr.strip()}")
        return False, [], 0
    matched, unknown_count = parse_identify_output(res.stdout or "")
    return True, matched, unknown_count


def scan_once(
    watch_dir: Path,
    state: Dict[str, dict],
    state_path: Path,
    pending: Dict[str, Tuple[dict, float]],
    settle_sec: float,
    threshold: float,
    db_path: Path,
    on_db_change: bool,
    once_mode: bool = False,
) -> int:
    processed_count = 0
    if not watch_dir.is_dir():
        return 0

    now = time.monotonic()
    for entry in sorted(watch_dir.iterdir(), key=lambda p: p.name):
        if not entry.is_dir() or entry.name.startswith("."):
            continue

        fp = compute_fingerprint(entry, db_path=db_path, include_db=on_db_change)
        if fp is None:
            continue

        key = str(entry.resolve())
        prev = state.get(key)

        # Already handled this exact input fingerprint (success or error) -> skip to prevent loops
        if prev and prev.get("fingerprint") == fp:
            pending.pop(key, None)
            continue

        # First time seeing this folder with no state entry, but transcript_named.md is already fresh -> adopt
        if prev is None and already_exported_and_fresh(entry, fp):
            state[key] = {
                "fingerprint": fp,
                "status": "adopted",
                "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            save_state(state_path, state)
            log(f"Adopted existing transcript_named.md (up-to-date): {entry.name}")
            continue

        # Debounce until input files stop changing
        if not once_mode:
            prev_pending = pending.get(key)
            if prev_pending is None or prev_pending[0] != fp:
                pending[key] = (fp, now)
                write_status(DEFAULT_STATUS_FILE, "settling", entry.name, 20, "Waiting for Vibe transcript…")
                continue
            if now - prev_pending[1] < settle_sec:
                continue

        # Verify transcript JSON is complete & valid before running
        if not is_transcript_ready(entry / "transcript.vibe.json"):
            if not once_mode:
                pending[key] = (fp, now)
            continue

        pending.pop(key, None)
        write_status(DEFAULT_STATUS_FILE, "processing", entry.name, 60, "Identifying speakers…")
        if not once_mode:
            notify_macos("WhoSpoke", "正在自动识别发言人", entry.name, sound=False)

        ok, matched, unknown_count = run_identify(entry, threshold=threshold, db_path=db_path)
        # Re-compute fingerprint AFTER writing speakerNames back into transcript.vibe.json
        # so the watcher never re-triggers on its own edit (loop prevention).
        post_fp = compute_fingerprint(entry, db_path=db_path, include_db=on_db_change) or fp
        now_iso = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
        state[key] = {
            "fingerprint": post_fp,
            "status": "ok" if ok else "error",
            "updatedAt": now_iso,
        }
        save_state(state_path, state)
        last_res = {
            "folder": entry.name,
            "ok": ok,
            "matched": matched,
            "unknownCount": unknown_count,
            "completedAt": now_iso,
        }
        write_status(DEFAULT_STATUS_FILE, "idle", None, 100, "Watching Vibe folder", last_result=last_res)
        if not once_mode:
            if ok:
                summary_parts = []
                if matched:
                    summary_parts.append("已识别: " + ", ".join(matched))
                if unknown_count:
                    summary_parts.append(f"另有 {unknown_count} 位未识别")
                body = " · ".join(summary_parts) if summary_parts else "处理完成"
                notify_macos("WhoSpoke · 识别完成", entry.name, body, sound=True)
            else:
                notify_macos("WhoSpoke · 识别失败", entry.name, "请查看 ~/Library/Logs/who-spoke-watch.log", sound=True)
        if ok:
            processed_count += 1

    return processed_count


def install_launchd_agent(watch_dir: Path, interval: float, settle_sec: float, threshold: float, on_db_change: bool) -> None:
    program_args = [
        str(ROOT_DIR / ".venv" / "bin" / "python"),
        str(ROOT_DIR / "watch_vibe.py"),
        "--dir",
        str(watch_dir),
        "--interval",
        str(interval),
        "--settle",
        str(settle_sec),
        "--threshold",
        str(threshold),
    ]
    if on_db_change:
        program_args.append("--on-db-change")

    plist_data = {
        "Label": LAUNCHD_LABEL,
        "ProgramArguments": program_args,
        "WorkingDirectory": str(ROOT_DIR),
        "RunAtLoad": True,
        "KeepAlive": True,
        "StandardOutPath": str(LAUNCHD_LOG),
        "StandardErrorPath": str(LAUNCHD_LOG),
        "EnvironmentVariables": {
            "PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "PYTHONUNBUFFERED": "1",
        },
    }
    LAUNCHD_PLIST.parent.mkdir(parents=True, exist_ok=True)
    LAUNCHD_LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(LAUNCHD_PLIST, "wb") as f:
        plistlib.dump(plist_data, f)

    subprocess.run(["launchctl", "unload", str(LAUNCHD_PLIST)], stderr=subprocess.DEVNULL)
    subprocess.run(["launchctl", "load", "-w", str(LAUNCHD_PLIST)], check=True)
    log(f"Installed & started LaunchAgent: {LAUNCHD_PLIST}")
    log(f"Logs: {LAUNCHD_LOG}")


def uninstall_launchd_agent() -> None:
    if LAUNCHD_PLIST.exists():
        subprocess.run(["launchctl", "unload", "-w", str(LAUNCHD_PLIST)], stderr=subprocess.DEVNULL)
        LAUNCHD_PLIST.unlink()
        log(f"Uninstalled LaunchAgent: {LAUNCHD_PLIST}")
    else:
        log(f"LaunchAgent not installed: {LAUNCHD_PLIST}")


def main() -> None:
    p = argparse.ArgumentParser(description="Watch Vibe folder and auto-export transcript_named.md")
    p.add_argument("--dir", default=str(DEFAULT_WATCH_DIR), help="Vibe directory to watch")
    p.add_argument("--db", default=str(DEFAULT_DB), help="Path to voiceprints.json")
    p.add_argument("--state", default=str(DEFAULT_STATE_FILE), help="Path to watch state JSON")
    p.add_argument("--interval", type=float, default=2.0, help="Polling interval in seconds (default: 2.0)")
    p.add_argument("--settle", type=float, default=3.0, help="Debounce settle time in seconds (default: 3.0)")
    p.add_argument("--threshold", type=float, default=0.52, help="Similarity threshold (default: 0.52)")
    p.add_argument("--on-db-change", action="store_true", help="Also re-export when voiceprints.json changes")
    p.add_argument("--once", action="store_true", help="Scan once and exit")
    p.add_argument("--install-agent", action="store_true", help="Install & start macOS LaunchAgent")
    p.add_argument("--uninstall-agent", action="store_true", help="Stop & remove macOS LaunchAgent")
    args = p.parse_args()

    watch_dir = Path(args.dir).expanduser().resolve()
    db_path = Path(args.db).expanduser().resolve()
    state_path = Path(args.state).expanduser().resolve()

    if args.install_agent:
        install_launchd_agent(watch_dir, args.interval, args.settle, args.threshold, args.on_db_change)
        return
    if args.uninstall_agent:
        uninstall_launchd_agent()
        return

    state = load_state(state_path)
    pending: Dict[str, Tuple[dict, float]] = {}

    if args.once:
        n = scan_once(
            watch_dir, state, state_path, pending,
            settle_sec=0.0, threshold=args.threshold, db_path=db_path,
            on_db_change=args.on_db_change, once_mode=True,
        )
        log(f"Scan complete. Newly exported: {n}")
        return

    stop = False

    def handle_sig(signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)

    log(f"Watching {watch_dir} (interval={args.interval}s, settle={args.settle}s, on_db_change={args.on_db_change})")
    write_status(DEFAULT_STATUS_FILE, "idle", None, 0, "Watching Vibe folder")
    while not stop:
        try:
            scan_once(
                watch_dir, state, state_path, pending,
                settle_sec=args.settle, threshold=args.threshold, db_path=db_path,
                on_db_change=args.on_db_change, once_mode=False,
            )
        except Exception as e:
            log(f"Watcher loop error: {e}")
        time.sleep(args.interval)
    log("Watcher stopped.")


if __name__ == "__main__":
    main()
