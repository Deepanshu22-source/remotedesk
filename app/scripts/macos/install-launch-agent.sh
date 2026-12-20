#!/usr/bin/env bash
set -euo pipefail

APP_BIN="${1:-/Applications/RemoteDesk.app/Contents/MacOS/RemoteDesk}"
PLIST_PATH="$HOME/Library/LaunchAgents/com.remotedesktop.app.plist"

if [ ! -x "$APP_BIN" ]; then
  echo "Error: RemoteDesk executable not found at $APP_BIN" >&2
  echo "Usage: $0 [/path/to/RemoteDesk.app/Contents/MacOS/RemoteDesk]" >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.remotedesktop.app</string>
  <key>ProgramArguments</key>
  <array>
    <string>$APP_BIN</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
EOF

launchctl unload "$PLIST_PATH" 2>/dev/null || true
launchctl load "$PLIST_PATH"
echo "Installed and loaded LaunchAgent: $PLIST_PATH"
