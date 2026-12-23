#!/bin/bash
# Connects Outfit Picker to your own Telegram bot. The token stays on this Mac, in ~/.outfit-picker/.env.
set -e
APP="${OUTFIT_APP:-$HOME/.outfit-picker}"; API="${TELEGRAM_API:-https://api.telegram.org}"; ENV="$APP/.env"; NODE="$APP/node/bin/node"
echo; echo "  Paste the token BotFather gave you, then press Return. It won't show as you paste."
read -rs -p "  Token: " TOKEN; echo; TOKEN="$(printf %s "$TOKEN" | tr -d '[:space:]')"
[[ "$TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] || { echo "  That doesn't look like a bot token. It should look like 1234567890:AbCd..."; exit 1; }
# passed through a file handle so the token never shows in the list of running programs
NAME="$(curl -fsS --config <(printf 'url = "%s/bot%s/getMe"\n' "$API" "$TOKEN") 2>/dev/null | "$NODE" -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).result.username' 2>/dev/null)" || true
[ -n "$NAME" ] || { echo "  Telegram didn't accept that token. Copy it again from BotFather."; exit 1; }
touch "$ENV"; chmod 600 "$ENV"; REST="$(grep -v '^TELEGRAM_BOT_TOKEN=' "$ENV" || true)"
{ [ -n "$REST" ] && printf '%s\n' "$REST"; printf 'TELEGRAM_BOT_TOKEN=%s\n' "$TOKEN"; } > "$ENV"
rm -f "$APP/data/telegram.json"
[ -n "$OUTFIT_APP" ] || launchctl kickstart -k "gui/$(id -u)/com.outfitpicker.server"
for _ in $(seq 20); do [ -f "$APP/data/telegram.json" ] && break; sleep 1; done
CODE="$("$NODE" -pe 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).code' "$APP/data/telegram.json")"
LINK="https://t.me/$NAME?start=$CODE"
echo; echo "  Almost done. Open this link and press Start in Telegram:"; echo "  $LINK"; echo
[ -n "$OUTFIT_APP" ] || open "$LINK"
