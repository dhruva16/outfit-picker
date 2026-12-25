#!/bin/bash
# Installs Outfit Picker as a background service that starts when you log in.
# Run once:  bash ~/Desktop/project/"outfit picker"/install.sh
# Run again any time to update it with the files in this folder. Your clothes and photos are kept.
set -e

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.outfit-picker"
LABEL="com.outfitpicker.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"

say() { printf "  %s\n" "$1"; }
fail() { printf "\n  Problem: %s\n\n" "$1"; exit 1; }

echo
echo "  Installing Outfit Picker"
echo

mkdir -p "$DEST"

# Find a program even when it's only set up in your zsh profile (nvm, Homebrew, etc.).
find_bin() {
  local name="$1" p c last=""
  p="$(command -v "$name" 2>/dev/null || true)"; [ -n "$p" ] && { echo "$p"; return; }
  for c in "$DEST/node/bin/$name" /opt/homebrew/bin/"$name" /usr/local/bin/"$name" "$HOME/.local/bin/$name" \
           "$HOME/.volta/bin/$name" "$HOME/.npm-global/bin/$name" "$HOME/.claude/local/$name"; do
    [ -x "$c" ] && { echo "$c"; return; }
  done
  for c in "$HOME"/.nvm/versions/node/*/bin/"$name" "$HOME"/.local/share/fnm/node-versions/*/installation/bin/"$name"; do
    [ -x "$c" ] && last="$c"
  done
  [ -n "$last" ] && { echo "$last"; return; }
  p="$(/bin/zsh -ilc "command -v $name" </dev/null 2>/dev/null | tail -n 1)"
  [ -x "$p" ] && echo "$p"
}

node_ok() { [ -n "$1" ] && [ "$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }

install_node() {
  say "Node.js isn't installed. Downloading it (no password needed, it stays inside $DEST)..."
  local arch base file sum tmp
  [ "$(uname -m)" = "arm64" ] && arch=arm64 || arch=x64
  base="https://nodejs.org/dist/latest-v22.x"
  file="$(curl -fsSL "$base/SHASUMS256.txt" | awk -v a="darwin-$arch.tar.gz" '$2 ~ a"$" {print $2; exit}')"
  sum="$(curl -fsSL "$base/SHASUMS256.txt" | awk -v a="darwin-$arch.tar.gz" '$2 ~ a"$" {print $1; exit}')"
  [ -n "$file" ] || fail "Couldn't reach nodejs.org to download Node.js. Check your internet and try again."
  tmp="$(mktemp -d)"
  curl -fL --progress-bar -o "$tmp/$file" "$base/$file" || fail "The Node.js download failed. Try again."
  echo "$sum  $tmp/$file" | shasum -a 256 -c - >/dev/null 2>&1 || fail "The Node.js download was corrupted. Try again."
  rm -rf "$DEST/node"; mkdir -p "$DEST/node"
  tar -xzf "$tmp/$file" -C "$DEST/node" --strip-components 1
  rm -rf "$tmp"
  NODE="$DEST/node/bin/node"
  say "Installed Node.js $("$NODE" -v)"
}

NODE="$(find_bin node || true)"
if node_ok "$NODE"; then say "Node.js $("$NODE" -v) found"; else install_node; fi

CLAUDE="$(find_bin claude || true)"
if [ -z "$CLAUDE" ]; then
  say "Claude Code isn't installed. Installing it..."
  curl -fsSL https://claude.ai/install.sh | bash >/dev/null || fail "Installing Claude Code failed. Try again."
  CLAUDE="$(find_bin claude || true)"
  [ -n "$CLAUDE" ] || fail "Claude Code installed but couldn't be found. Open a new Terminal window and run this again."
fi
say "Claude Code found at $CLAUDE"

# Outfit Picker uses your SECOND Claude account, kept in its own folder.
# Your main account (plain `claude`, ~/.claude) is only used while the second one is signed out.
ACCOUNT_DIR="$HOME/.claude-account2"
mkdir -p "$ACCOUNT_DIR"
c2() { env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR="$ACCOUNT_DIR" "$CLAUDE" "$@"; }
signed_in() { (cd "$DEST" && c2 -p "Reply with the word ok" --output-format json </dev/null 2>/dev/null | grep -Eq '"is_error": ?false'); }

say "Checking your second Claude account is signed in..."
if ! signed_in; then
  echo
  say "Sign in with your SECOND Claude Pro account (not your main one)."
  say "A browser window will open. If it shows your main account, switch accounts"
  say "there first, or copy the link into a private window."
  echo
  c2 auth login || fail "Sign-in didn't finish. Run this again to retry."
  signed_in || fail "Still not signed in. Run this again to retry."
fi
say "Second account signed in ($(c2 auth status --text 2>/dev/null | grep -iE 'email' | head -n 1 | sed 's/^[^:]*: *//'))"

# Add a `claude2` command for using the second account yourself.
if ! grep -q "claude-account2" "$HOME/.zshrc" 2>/dev/null; then
  printf '\n# Second Claude account (added by Outfit Picker)\nalias claude2='"'"'CLAUDE_CONFIG_DIR=$HOME/.claude-account2 claude'"'"'\n' >> "$HOME/.zshrc"
  say "Added the 'claude2' command for your second account (works in new Terminal windows)"
fi


# Stop the old copy before checking the port, so it doesn't count as "in use".
launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
sleep 1

# Copy the app out of Desktop (macOS blocks background apps from reading Desktop).
mkdir -p "$DEST/public" "$DEST/logs"
cp "$SRC/server.js" "$SRC/photos.js" "$SRC/studio.js" "$SRC/studio.py" "$SRC/shop.js" "$SRC/stylist.js" "$SRC/draw.js" "$SRC/telegram.js" "$SRC/auto.js" "$SRC/cutout.js" "$SRC/package.json" "$DEST/"
cp "$SRC/public/index.html" "$DEST/public/"
if [ -f "$SRC/.env" ]; then cp "$SRC/.env" "$DEST/.env"; fi
# Bring over anything saved while running it from this folder.
if [ -d "$SRC/data" ] && [ ! -d "$DEST/data" ]; then cp -R "$SRC/data" "$DEST/data"; say "Moved your saved closet into $DEST/data"; fi

# Photo cleanup needs a couple of packages (an AI background remover and an image library).
NPM="$(dirname "$NODE")/npm"
[ -x "$NPM" ] || NPM="$(find_bin npm || true)"
DEPS_HASH="$(shasum "$DEST/package.json" | cut -d' ' -f1)"
if [ ! -d "$DEST/node_modules/@imgly/background-removal-node" ] || [ "$(cat "$DEST/.deps" 2>/dev/null)" != "$DEPS_HASH" ]; then
  say "Installing photo cleanup (about 150 MB, first time only)..."
  if (cd "$DEST" && PATH="$(dirname "$NODE"):$PATH" "$NPM" install --omit=dev --no-audit --no-fund --loglevel=error >"$DEST/logs/npm.log" 2>&1); then
    echo "$DEPS_HASH" > "$DEST/.deps"; say "Photo cleanup installed"
  else
    say "Photo cleanup couldn't be installed (see $DEST/logs/npm.log). Everything else still works."
  fi
fi

# Photo studio: the open-source FLUX.2 [klein] 4B image model, run on this Mac's GPU with mflux.
MFLUX_VERSION="0.25.0"
if [ "$(uname -m)" != "arm64" ]; then
  say "The photo studio needs an Apple Silicon Mac, so it's skipped. Everything else works."
else
  UV="$(find_bin uv || true)"
  if [ -z "$UV" ]; then
    say "Installing uv (a Python installer)..."
    curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh >/dev/null 2>&1 || true
    UV="$HOME/.local/bin/uv"
  fi
  if [ -x "$UV" ]; then
    if [ ! -x "$DEST/py/bin/python" ] || [ "$(cat "$DEST/.studio" 2>/dev/null)" != "$MFLUX_VERSION" ]; then
      say "Setting up the photo studio..."
      "$UV" venv --quiet --python 3.12 "$DEST/py" >"$DEST/logs/studio-install.log" 2>&1 || true
      if "$UV" pip install --quiet --python "$DEST/py/bin/python" "mflux==$MFLUX_VERSION" >>"$DEST/logs/studio-install.log" 2>&1; then
        echo "$MFLUX_VERSION" > "$DEST/.studio"
      else
        say "The photo studio couldn't be installed (see $DEST/logs/studio-install.log). Everything else still works."
      fi
    fi
    if [ -f "$DEST/.studio" ] && [ ! -f "$DEST/.studio-model" ]; then
      say "Downloading the photo studio's image model (about 8 GB, first time only). This can take a while..."
      if (cd "$DEST" && "$DEST/py/bin/python" studio.py --warmup); then
        touch "$DEST/.studio-model"; say "Photo studio ready"
      else
        say "The model download didn't finish. Run this installer again to resume."
      fi
    fi
  else
    say "Couldn't install uv, so the photo studio is skipped. Everything else still works."
  fi
fi

# Pick the port: the one in .env, or the first free one from 3000.
port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
PORT="$(grep -E '^PORT=' "$DEST/.env" 2>/dev/null | cut -d= -f2 | tr -d '[:space:]')"
if [ -n "$PORT" ]; then
  port_busy "$PORT" && fail "Port $PORT is already used by another app. Change PORT in .env and run this again."
else
  PORT=3000
  while port_busy "$PORT"; do PORT=$((PORT + 1)); [ "$PORT" -gt 3050 ] && fail "No free port found between 3000 and 3050."; done
  echo "PORT=$PORT" >> "$DEST/.env"
fi

ENV_PATH="$(dirname "$NODE"):$(dirname "$CLAUDE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DEST/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$DEST</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$ENV_PATH</string>
    <key>CLAUDE_BIN</key><string>$CLAUDE</string>
    <key>PORT</key><string>$PORT</string>
    <key>CLAUDE_CONFIG_DIR</key><string>$ACCOUNT_DIR</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DEST/logs/server.log</string>
  <key>StandardErrorPath</key><string>$DEST/logs/server.log</string>
</dict>
</plist>
PL

launchctl bootstrap "gui/$UID_NUM" "$PLIST"

# Wait for it to answer.
for i in $(seq 1 20); do
  if curl -fsS "http://localhost:$PORT/api/state" >/dev/null 2>&1; then
    say "Running at http://localhost:$PORT"
    say "It starts by itself when you log in. Your data is in $DEST/data"
    echo
    open "http://localhost:$PORT"
    exit 0
  fi
  sleep 0.5
done
echo
say "It didn't start. Last lines of the log:"
tail -n 20 "$DEST/logs/server.log" 2>/dev/null | sed 's/^/    /'
exit 1
