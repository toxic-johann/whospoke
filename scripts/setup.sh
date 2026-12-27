#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

BUILD_APP=0
BUILD_DMG=0
SKIP_SENSEVOICE=0
for arg in "$@"; do
  case "$arg" in
    --build-app) BUILD_APP=1 ;;
    --build-dmg) BUILD_DMG=1 ;;
    --skip-sensevoice) SKIP_SENSEVOICE=1 ;;
    *) echo "Unknown option: $arg"; exit 1 ;;
  esac
done

echo "==> [1/4] Checking macOS environment..."
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: WhoSpoke currently supports macOS 14.2+ (Apple Silicon)."
  exit 1
fi

export PATH="$HOME/.local/bin:$HOME/.local/node/bin:$HOME/.cargo/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  echo "==> Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi

echo "==> [2/4] Setting up unified Python 3.12 virtual environment (.venv)..."
if [ ! -d "$ROOT_DIR/.venv" ]; then
  uv venv --python 3.12 "$ROOT_DIR/.venv"
fi
uv pip install --python "$ROOT_DIR/.venv/bin/python" sherpa-onnx mlx-whisper parakeet-mlx numpy

echo "==> [3/4] Downloading open-source offline models to models/..."
mkdir -p "$ROOT_DIR/models"

CAMPPLUS="$ROOT_DIR/models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
if [ ! -f "$CAMPPLUS" ] || [ "$(stat -f%z "$CAMPPLUS" 2>/dev/null || echo 0)" -lt 10000000 ]; then
  echo "  -> Downloading 3D-Speaker CAM++ voiceprint model (~28 MB)..."
  rm -f "$CAMPPLUS.part"
  curl -L --fail -o "$CAMPPLUS.part" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
  mv -f "$CAMPPLUS.part" "$CAMPPLUS"
fi

SEG_DIR="$ROOT_DIR/models/pyannote-segmentation-3-0"
if [ ! -f "$SEG_DIR/model.int8.onnx" ] || [ "$(stat -f%z "$SEG_DIR/model.int8.onnx" 2>/dev/null || echo 0)" -lt 1000000 ]; then
  echo "  -> Downloading pyannote-segmentation-3-0 INT8 (~6 MB)..."
  TMP_TAR="$(mktemp)"
  curl -L --fail -o "$TMP_TAR" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
  rm -rf "$SEG_DIR" "$ROOT_DIR/models/sherpa-onnx-pyannote-segmentation-3-0"
  tar -xjf "$TMP_TAR" -C "$ROOT_DIR/models"
  mv "$ROOT_DIR/models/sherpa-onnx-pyannote-segmentation-3-0" "$SEG_DIR"
  rm -f "$TMP_TAR"
fi

if [ "$SKIP_SENSEVOICE" -eq 0 ]; then
  SV_DIR="$ROOT_DIR/models/sense-voice-int8"
  if [ ! -f "$SV_DIR/model.int8.onnx" ] || [ "$(stat -f%z "$SV_DIR/model.int8.onnx" 2>/dev/null || echo 0)" -lt 50000000 ]; then
    echo "  -> Downloading SenseVoiceSmall INT8-only package (~228 MB)..."
    TMP_TAR="$(mktemp)"
    curl -L --fail -o "$TMP_TAR" \
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2"
    rm -rf "$SV_DIR" "$ROOT_DIR/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
    tar -xjf "$TMP_TAR" -C "$ROOT_DIR/models"
    mv "$ROOT_DIR/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17" "$SV_DIR"
    rm -f "$TMP_TAR"
  fi
fi

echo "==> [4/4] Checking native macOS dual-track recorder..."
if [ -f "$ROOT_DIR/recorder/who_spoke_recorder.swift" ] && command -v swiftc >/dev/null 2>&1; then
  swiftc -O -framework AVFoundation -framework CoreAudio -framework AudioToolbox \
    "$ROOT_DIR/recorder/who_spoke_recorder.swift" -o "$ROOT_DIR/recorder/who-spoke-recorder"
elif [ -x "$ROOT_DIR/recorder/who-spoke-recorder" ]; then
  echo "  -> Using pre-compiled recorder binary ($ROOT_DIR/recorder/who-spoke-recorder)"
else
  echo "Error: Xcode Command Line Tools (swiftc) required to compile recorder. Run: xcode-select --install"
  exit 1
fi

mkdir -p "$ROOT_DIR/data" "$HOME/Documents/WhoSpoke" "$HOME/.config/who-spoke"

# Register this clone path in ~/.config/who-spoke/config.json if whoSpokeHome is not already configured
"$ROOT_DIR/.venv/bin/python" - "$ROOT_DIR" <<'PY'
import json, os, sys
from pathlib import Path
root_dir = sys.argv[1]
cfg_path = Path.home() / ".config/who-spoke/config.json"
cfg = {}
if cfg_path.is_file():
    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    except Exception:
        cfg = {}
if not cfg.get("whoSpokeHome"):
    cfg["whoSpokeHome"] = root_dir
    cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(cfg_path, 0o600)
    print(f"Configured whoSpokeHome -> {root_dir} in {cfg_path}")
PY

if [ "$BUILD_DMG" -eq 1 ]; then
  echo "==> Building WhoSpoke macOS .dmg installer (Tauri v2)..."
  cd "$ROOT_DIR/app"
  pnpm install
  pnpm tauri build --bundles dmg
  echo "Built DMG in: $ROOT_DIR/app/src-tauri/target/release/bundle/dmg/"
elif [ "$BUILD_APP" -eq 1 ]; then
  echo "==> Building WhoSpoke.app (Tauri v2)..."
  cd "$ROOT_DIR/app"
  pnpm install
  pnpm tauri build --bundles app
  echo "Built: $ROOT_DIR/app/src-tauri/target/release/bundle/macos/WhoSpoke.app"
  echo "Install with: cp -R \"$ROOT_DIR/app/src-tauri/target/release/bundle/macos/WhoSpoke.app\" /Applications/"
else
  echo ""
  echo "Setup complete! Next steps:"
  echo "  - Run CLI:          ./who-spoke --help"
  echo "  - Run desktop dev:  cd app && pnpm install && pnpm tauri dev"
  echo "  - Build macOS app:  ./scripts/setup.sh --build-app"
  echo "  - Build .dmg:       ./scripts/setup.sh --build-dmg"
fi
