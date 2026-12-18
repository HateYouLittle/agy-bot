#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${AGY_BOT_REPO_URL:-https://github.com/HateYouLittle/agy-bot.git}"
AGY_BOT_HOME="${AGY_BOT_HOME:-$HOME/.agy-bot}"
APP_DIR="$AGY_BOT_HOME/app"
BIN_DIR="$HOME/.local/bin"
LOCAL_SRC=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      LOCAL_SRC="${2:-.}"
      shift 2
      ;;
    --home)
      AGY_BOT_HOME="${2:?Missing --home value}"
      APP_DIR="$AGY_BOT_HOME/app"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [--local <source-dir>] [--home <agy-bot-home>]

Installs agy-bot into ~/.agy-bot/app and symlinks ~/.local/bin/agy-bot.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

echo "[agy-bot] Checking prerequisites..."
if ! command -v node >/dev/null 2>&1; then
  echo "[agy-bot] ERROR: Node.js >= 22.13.0 is required." >&2
  exit 1
fi

NODE_OK="$(node -e 'const [maj,min]=process.versions.node.split(".").map(Number); console.log(maj>22||(maj===22&&min>=13)?"ok":"no")')"
if [[ "$NODE_OK" != "ok" ]]; then
  echo "[agy-bot] ERROR: Found Node.js v$(node -v); Node.js >= 22.13.0 is required for node:sqlite." >&2
  exit 1
fi

if ! command -v agy >/dev/null 2>&1; then
  echo "[agy-bot] WARNING: 'agy' (Google Antigravity CLI) not found in PATH yet. Install and run 'agy login' before starting the gateway."
fi

mkdir -p "$AGY_BOT_HOME" "$BIN_DIR"

if [[ -n "$LOCAL_SRC" ]]; then
  SRC_ABS="$(cd "$LOCAL_SRC" && pwd)"
  echo "[agy-bot] Building from local directory: $SRC_ABS"
  (cd "$SRC_ABS" && npm install && npm run build)
  ln -sf "$SRC_ABS/dist/bin/agy-bot.js" "$BIN_DIR/agy-bot"
else
  if [[ -d "$APP_DIR/.git" ]]; then
    echo "[agy-bot] Updating existing installation in $APP_DIR..."
    git -C "$APP_DIR" pull --ff-only
  else
    echo "[agy-bot] Cloning $REPO_URL into $APP_DIR..."
    git clone --depth 1 "$REPO_URL" "$APP_DIR"
  fi
  (cd "$APP_DIR" && npm install && npm run build)
  ln -sf "$APP_DIR/dist/bin/agy-bot.js" "$BIN_DIR/agy-bot"
fi

chmod +x "$BIN_DIR/agy-bot"

echo ""
echo "[agy-bot] Installed successfully: $BIN_DIR/agy-bot"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "[agy-bot] Add $BIN_DIR to your PATH:"
  echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
fi
echo ""
echo "[agy-bot] Next steps:"
echo "  1. agy-bot setup          # Interactive bot & channel onboarding (Feishu / Weixin)"
echo "  2. agy-bot doctor         # Verify runtime, credentials, permissions & gateway health"
echo "  3. agy-bot service install # Enable background systemd / launchd auto-start"
