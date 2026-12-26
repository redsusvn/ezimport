#!/usr/bin/env bash
set -euo pipefail

echo "=================================================="
echo " ezimport — SillyTavern Server Plugin Installer"
echo "=================================================="

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ST_ROOT=""

if [ -f "$SCRIPT_DIR/../../../../../config.yaml" ]; then
  ST_ROOT="$(cd "$SCRIPT_DIR/../../../../.." && pwd)"
elif [ -f "$SCRIPT_DIR/../../../../config.yaml" ]; then
  ST_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
elif [ -f "$SCRIPT_DIR/../../../config.yaml" ]; then
  ST_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
elif [ -f "$SCRIPT_DIR/../config.yaml" ]; then
  ST_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  read -rp "Enter your SillyTavern root folder path: " ST_ROOT
fi

if [ ! -f "$ST_ROOT/config.yaml" ]; then
  echo "[ERROR] Could not find config.yaml in '$ST_ROOT'."
  exit 1
fi

PLUGIN_DEST="$ST_ROOT/plugins/ezimport"
echo "[1/3] Copying server plugin to '$PLUGIN_DEST'..."
mkdir -p "$PLUGIN_DEST"
cp -R "$SCRIPT_DIR/server-plugin/." "$PLUGIN_DEST/"

echo "[2/3] Installing Node dependencies (@heretic-tech/apostate, patchright)..."
(cd "$PLUGIN_DEST" && npm install --no-audit --no-fund --loglevel=error)

echo "[3/3] Enabling enableServerPlugins in config.yaml..."
if grep -qE '^#?[[:space:]]*enableServerPlugins:[[:space:]]*false' "$ST_ROOT/config.yaml"; then
  sed -i.bak -E 's/^#?[[:space:]]*enableServerPlugins:[[:space:]]*false/enableServerPlugins: true/' "$ST_ROOT/config.yaml"
  rm -f "$ST_ROOT/config.yaml.bak"
  echo "Enabled enableServerPlugins: true in config.yaml"
elif ! grep -qE '^enableServerPlugins:[[:space:]]*true' "$ST_ROOT/config.yaml"; then
  printf '\nenableServerPlugins: true\n' >> "$ST_ROOT/config.yaml"
  echo "Added enableServerPlugins: true to config.yaml"
else
  echo "enableServerPlugins already enabled."
fi

echo ""
echo "=================================================="
echo " Done! Restart SillyTavern to activate ezimport."
echo " Then open ezimport in the Character panel and"
echo " click 'Setup Browser' / '1-Click Install' if needed."
echo "=================================================="
