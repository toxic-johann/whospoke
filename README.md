# WhoSpoke

**Bot-free, local-first macOS meeting recorder with cross-meeting voiceprints and a People Hub — built for Apple Silicon.**

No bots joining your calls. Core recording, transcription, diarization, and voiceprint matching run **100% locally on your Mac** — audio never leaves your machine.

![WhoSpoke Meetings & Voiceprints](docs/screenshots/meetings.png)

## Why WhoSpoke?

Most local meeting recorders stop at single-file transcription (`Speaker 1`, `Speaker 2`) and force you to re-label speakers every call. WhoSpoke connects the full local workflow:

- **Native Dual-Track macOS Recording (macOS 14.2+)**: Captures system audio via Core Audio Process Tap (no Screen Recording permission needed) + microphone via `AVAudioEngine` into separate 16kHz tracks (`mic.wav` + `system.wav`), with automatic microphone reconnection and silence-gap alignment when switching AirPods / speakers mid-call.
- **Meeting App Detection**: Optional Core Audio per-process mic monitor for Zoom, Chrome/Meet, Slack, Teams, FaceTime, etc. (Notify or Auto-Record + Auto-Stop).
- **Fast Local Apple Silicon ASR**: Powered by **MLX Whisper** (`large-v3-turbo`) and **Parakeet TDT 0.6B v2**, plus per-meeting on-demand language re-transcription.
- **Unlimited-Speaker Diarization & Cross-Meeting Voiceprints**: Uses `pyannote-segmentation-3-0` + `3D-Speaker CAM++` (`sherpa-onnx`) without an 8-speaker cap.
- **People Hub**: Organizes meetings around *people* (Direct Reports, Peers, Product, Stakeholders) with 60s voiceprint playback, inline rename/merge, per-person timelines, manager notes, and follow-ups.
- **Drag-and-Drop Audio Import**: Drop any `.m4a`, `.mp3`, `.wav`, or `.mp4` file onto the window for local transcription, diarization, and voiceprint matching.
- **Optional Local AI Assistant**: Talk (offline SenseVoiceSmall INT8) or type against your local meeting library via **Ollama / LM Studio** (100% offline), or your own **Claude Code**, **Antigravity (`agy`)**, **Codex CLI**, or **Anthropic / Gemini / OpenAI API** credentials.

## Quick Start (Recommended: Build from Source)

Requires **macOS 14.2+ (Apple Silicon)**, Xcode Command Line Tools (`swiftc`), Rust, and Node/pnpm.

```bash
git clone https://github.com/toxic-johann/whospoke.git && cd whospoke && ./scripts/setup.sh --build-app
```

What `./scripts/setup.sh` sets up locally:
1. Installs `uv` (if missing) and creates a single Python 3.12 `.venv` (`sherpa-onnx`, `mlx-whisper`, `parakeet-mlx`, `numpy`).
2. Downloads open-source ONNX models (~265 MB total: `3D-Speaker CAM++` 28 MB, `pyannote-segmentation-3-0 INT8` 6 MB, `SenseVoiceSmall INT8` 230 MB — skip SenseVoice with `--skip-sensevoice`). MLX ASR weights (~1.6 GB for Whisper `large-v3-turbo`) download on first transcription.
3. Compiles the native Swift dual-track recorder (`recorder/who-spoke-recorder`, ~125 KB).
4. Registers the clone path in `~/.config/who-spoke/config.json` and builds `/Applications/WhoSpoke.app` (install with `cp -R app/src-tauri/target/release/bundle/macos/WhoSpoke.app /Applications/`).

### Pre-built `.dmg` (Unsigned Community Build)

You can also grab the lightweight Tauri `.dmg` (~3 MB) from **[GitHub Releases](https://github.com/toxic-johann/whospoke/releases/latest)** and drag `WhoSpoke.app` into `/Applications`.

> **Important notes on the `.dmg`:**
> - **Not Apple-notarized yet**: If macOS Gatekeeper blocks first launch, run `xattr -cr /Applications/WhoSpoke.app` (or build from source above).
> - **Local runtime still required**: The `.dmg` only bundles the native UI shell; you still need to clone this repo and run `./scripts/setup.sh` once to install the local Python MLX environment, ONNX models, and Swift recorder.

## How Cross-Meeting Voiceprints Work

- **Speaker embeddings**: Extracts 192-dim embeddings using `3D-Speaker CAM++` (`sherpa-onnx`, CPU ONNX) from up to 14 clean speech chunks per speaker.
- **Multi-sample centroids**: Multiple enrolled samples for the same person across meetings are averaged and L2-normalized into a unit centroid, then matched by cosine similarity.
- **Conservative threshold (`0.52`)**: Speakers scoring below `0.52` stay labeled `Unknown` rather than forcing a false match. You can listen to up to 60s of their cleanest concatenated turns in People Hub and enroll or merge them in one click.
- **Accuracy caveats**: Not yet formally benchmarked on public corpora (e.g., AMI / VoxCeleb); tested in daily personal use across 15+ real work meetings (1-on-1s up to 12-person syncs). Dual-track capture (`mic.wav` vs `system.wav`) significantly improves accuracy by isolating the local user cleanly, whereas distant room-mic / speakerphone audio yields lower cosine scores and benefits from enrolling a room-mic sample.

## Local Performance (Measured on Apple M3 Max, 48 GB)

- **Pure ASR (`mlx-whisper` `large-v3-turbo`)**: ~59–66x realtime (6.4-min English meeting in 5.85s; 4.5-min Mandarin/English meeting in 4.57s).
- **Pure ASR (`parakeet-tdt-0.6b-v2`, English-only)**: ~110x realtime (6.4-min meeting in 3.49s).
- **End-to-end pipeline (ASR + `pyannote` diarization + `CAM++` voiceprint matching)**: On single-mic or multi-speaker audio, CPU diarization adds ~2s per minute of audio (e.g., ~41s for a 19-min recording, ~15–20x realtime end-to-end).

## Privacy & Data Boundaries

- **Zero Telemetry**: WhoSpoke has no analytics, crash reporting, or background network calls.
- **Audio Never Leaves Your Mac**: Capture, MLX transcription, diarization, and voiceprint matching are 100% local and offline.
- **Optional AI Assistant Boundary**:
  - Using **Ollama / LM Studio** keeps prompts and transcripts **100% local**.
  - Explicitly selecting a cloud CLI or API (**Claude Code**, **Antigravity**, **Codex**, or **Anthropic / Gemini / OpenAI API**) sends your prompt and the selected meeting's text transcript to that provider under your own credentials.
- **API Key & CLI Safety**: Optional API keys are stored locally in `~/.config/who-spoke/config.json` (`0600` permissions) and passed via `0600` temporary header files (never in process CLI arguments). Auto-approving CLI agent actions (`--dangerously-skip-permissions`) is **disabled by default** and must be opted into in Settings.

## Configuration (Optional Personal Overlay)

WhoSpoke reads optional settings from `~/.config/who-spoke/config.json` (or env vars `WHO_SPOKE_DATA_DIR`, `WHO_SPOKE_RECORDINGS_DIR`, `WHO_SPOKE_SELF_NAME`), making it easy to keep your private voiceprints and meeting notes in a separate private repo:

```json
{
  "whoSpokeHome": "~/Workspace/whospoke",
  "recordingsDir": "~/Documents/WhoSpoke",
  "dataDir": "~/Workspace/my-private-notes/data",
  "selfName": "Alex",
  "assistantWrapper": []
}
```

## CLI Usage

```bash
./who-spoke list
./who-spoke enroll ~/Documents/WhoSpoke/2026-01-15_1on1 --speaker 1 --name "Alice"
./who-spoke identify ~/Documents/WhoSpoke/2026-01-16_sync --export-md --write-vibe-json
./who-spoke recluster ~/Documents/WhoSpoke/2026-01-16_allhands --apply
```

## License

MIT
