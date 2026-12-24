#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="$ROOT_DIR/WhoSpokeWatch.app"
LOG_PATH="$HOME/Library/Logs/who-spoke-watch.log"

# Stop existing watcher instances
pkill -f "$ROOT_DIR/watch_vibe.py" 2>/dev/null || true

# Build AppleScript launcher that detaches the watcher immediately so macOS
# does not hold a PreventUserIdleSystemSleep ("handling Apple event") assertion.
rm -rf "$APP_PATH"
osacompile -o "$APP_PATH" -e \
  "do shell script \"nohup $ROOT_DIR/who-spoke-watch </dev/null >> $LOG_PATH 2>&1 &\""

/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$APP_PATH/Contents/Info.plist" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Set :LSUIElement true" "$APP_PATH/Contents/Info.plist"

codesign --force --deep --sign - "$APP_PATH"
open -g "$APP_PATH"
echo "Rebuilt and launched $APP_PATH (background watcher detached; sleep-safe)."
