#!/bin/bash
# FPV Sync installer for macOS. Double-click it, or run: bash install.command
# Testing only: FPVSYNC_DEST=<folder> copies there and changes nothing else in Premiere.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/fpvsync"
DEST="${FPVSYNC_DEST:-$HOME/Library/Application Support/Adobe/CEP/extensions/fpvsync}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
ok() { echo "[ok] $1"; }
bad() { echo "[!!] $1"; }

[ -f "$SRC/CSXS/manifest.xml" ] || { bad "Can't find the 'fpvsync' folder next to this script."; exit 1; }

# 1. Python 3.10+
PY=""
for c in /Library/Frameworks/Python.framework/Versions/3.*/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  [ -x "$c" ] && "$c" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null || continue
  PY="$c"
  "$c" -c 'import numpy' 2>/dev/null && break       # prefer one that already has numpy
done
[ -n "$PY" ] || { bad "Python 3.10 or newer is missing: https://www.python.org/downloads/"; exit 1; }
ok "Python: $PY"
if ! "$PY" -c 'import numpy' 2>/dev/null; then
  "$PY" -m pip install --user --quiet numpy || { bad "numpy couldn't be installed for $PY"; exit 1; }
fi
ok "numpy"

# 2. Copy the panel; settings and the analysis cache in place are kept
[ -L "$DEST" ] && { bad "$DEST is a link to a development copy; leaving it alone."; exit 1; }
mkdir -p "$DEST" || exit 1
for f in "$SRC"/*; do
  [ "$(basename "$f")" = config.json ] && [ -f "$DEST/config.json" ] && continue
  cp -R "$f" "$DEST/" || { bad "Couldn't copy $f"; exit 1; }
done
"$PY" - "$DEST/config.json" "$PY" <<'PYEOF' || { bad "Couldn't write config.json"; exit 1; }
import json, sys
p = sys.argv[1]
c = json.load(open(p, encoding="utf-8-sig"))
c["python"] = sys.argv[2]
json.dump(c, open(p, "w", encoding="utf-8"), indent=2)
PYEOF
ok "Panel copied to $DEST"

# 3. ffmpeg
if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then ok "ffmpeg"
else bad "ffmpeg is missing. Install Homebrew (https://brew.sh), then run: brew install ffmpeg"; fi

[ -n "${FPVSYNC_DEST:-}" ] && exit 0

# 4. The panel isn't signed by Adobe: ask before allowing unsigned panels
echo
echo "FPV Sync isn't signed by Adobe. Premiere only loads it with the setting 'PlayerDebugMode', which"
echo "lets ANY unsigned CEP panel load in your Adobe apps, not just this one."
read -r -p "Turn it on? [y/N] " a
case "$a" in
  [yY]*) for v in 9 10 11 12 13 14; do defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; done; ok "Unsigned panels allowed" ;;
  *) bad "Not changed: Premiere won't load FPV Sync until you turn it on." ;;
esac

# 5. The Crop Helper (UXP). The old version goes first: with two registered, Premiere loads the old one
UPIA="/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent"
echo
read -r -p "Install the Crop Helper panel (adds the Crop effect and selects clips in Premiere 2027)? [y/N] " a
case "$a" in
  [yY]*)
    if [ ! -x "$UPIA" ]; then bad "Adobe's plugin installer wasn't found: update the Creative Cloud app."
    else
      T="$(mktemp -d)"
      (cd "$SRC/uxp-crop-helper" && zip -q -X "$T/FPV-Sync-Crop-Helper.ccx" manifest.json index.html main.js)
      "$UPIA" --remove "FPV Sync Crop Helper" >/dev/null 2>&1
      if "$UPIA" --install "$T/FPV-Sync-Crop-Helper.ccx" 2>&1 | grep -q "Installation Successful"; then ok "Crop Helper installed"
      else bad "The Crop Helper couldn't be installed."; fi
      rm -rf "$T"
    fi ;;
esac
echo; echo "Restart Premiere Pro, then open Window > Extensions > FPV Sync and Window > UXP Plugins > FPV Sync Crop Helper."
