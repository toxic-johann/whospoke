# WhoSpoke

**Bot-free, 100% local macOS meeting recorder with cross-meeting voiceprints and a People Hub — built for Apple Silicon.**

No bots joining your calls. No audio or transcripts ever leave your Mac.

![WhoSpoke Meetings & Voiceprints](docs/screenshots/meetings.png)

## Why WhoSpoke?

Most local meeting recorders stop at single-file transcription (`Speaker 1`, `Speaker 2`) and force you to re-label speakers every single meeting. WhoSpoke connects the full local loop:

- **Native Dual-Track macOS Recording (macOS 14.2+)**: Captures system audio via Core Audio Process Tap (no Screen Recording permission needed) + microphone via `AVAudioEngine` into separate tracks (`mic.wav` + `system.wav`), with automatic microphone reconnection on AirPods / speaker switches.
- **Meeting App Detection**: Optional Core Audio per-process mic monitor for Zoom, Chrome/Meet, Slack, Teams, FaceTime, etc. (Notify or Auto-Record + Auto-Stop).
- **Fast Local Apple Silicon ASR**: Powered by **MLX Whisper** (`large-v3-turbo`, ~60x realtime on M3 Max — 1 hr meeting in <1 min) and **Parakeet TDT 0.6B v2** (~110x realtime for English).
- **Unlimited-Speaker Diarization + Cross-Meeting Voiceprints**: Uses `pyannote-segmentation-3-0` + `3D-Speaker CAM++` (`sherpa-onnx`) to separate speakers with no 8-speaker cap and remember voices across meetings.
- **People Hub**: Organizes meetings around *people* (Direct Reports, Peers, Product, Stakeholders) with voiceprint playback, inline rename/merge, per-person meeting timelines, manager notes, and follow-up tracking.
- **Drag-and-Drop Audio Import**: Drop any `.m4a`, `.mp3`, `.wav`, or `.mp4` file onto the window for automatic transcription, diarization, and voiceprint matching.
- **Built-in Local AI Assistant**: Talk (offline SenseVoiceSmall INT8) or type directly to **Claude Code**, **Antigravity (`agy`)**, **Codex CLI**, or **Ollama / OpenAI-compatible APIs** against your local meeting library.

## Download (macOS Apple Silicon)

Download the pre-built `.dmg` from **[GitHub Releases](https://github.com/toxic-johann/whospoke/releases/latest)** and drag `WhoSpoke.app` into `/Applications`.

> Because community builds are not Apple-notarized yet, if macOS Gatekeeper blocks the first launch, run:
> ```bash
> xattr -cr /Applications/WhoSpoke.app
> ```
> Then run `./scripts/setup.sh` once to install the local Python MLX environment, open-source ONNX models, and native Swift recorder.

## Quick Start from Source (macOS 14.2+, Apple Silicon)

```bash
git clone https://github.com/toxic-johann/whospoke.git
cd whospoke
chmod +x scripts/setup.sh
./scripts/setup.sh --build-app
```

`scripts/setup.sh` automatically installs `uv` (if needed), creates a unified Python 3.12 `.venv`, downloads the open-source ONNX models (`CAM++`, `pyannote-segmentation-3-0`, `SenseVoiceSmall INT8`), compiles the native Swift dual-track recorder, and builds `WhoSpoke.app`.

## Configuration (Optional Personal Overlay)

WhoSpoke reads optional settings from `~/.config/who-spoke/config.json` (or env vars `WHO_SPOKE_DATA_DIR`, `WHO_SPOKE_RECORDINGS_DIR`, `WHO_SPOKE_SELF_NAME`), making it easy to keep your private voiceprints and meeting notes in a separate private repo or folder:

```json
{
  "whoSpokeHome": "~/Workspace/who-spoke-oss",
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

## Privacy & Security

- **Zero Telemetry**: WhoSpoke never phones home or sends analytics. All audio capture, MLX transcription, diarization, and voiceprint matching run 100% locally on your Mac.
- **API Keys**: Optional LLM API keys are stored locally in `~/.config/who-spoke/config.json` (`0600` permissions) and are never passed as command-line arguments.
- **CLI Agent Safety**: Auto-approving local CLI agent actions (`--dangerously-skip-permissions`) is **disabled by default** and can be toggled explicitly in Settings.

## License

MIT
