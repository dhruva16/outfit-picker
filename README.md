# Wardrobe (local)

Your outfit-picker dashboard, running on your own computer at http://localhost:3000.

## Setup (once)

1. Node.js 18 or newer
2. Claude Code (the installer adds it if missing)
3. Optional: copy `.env.example` to `.env` to change the port or model

## Install (once)

    bash ~/Desktop/project/"outfit picker"/install.sh

This sets Outfit Picker up as a background service, like a normal app: it starts by itself when you log in, restarts if it crashes, and needs no Terminal window. It opens in your browser when it's done.

Run `install.sh` again any time to update the running copy with the files in this folder.

To stop it and remove the service: `bash uninstall.sh` (your data is kept).

Double-click `start.command` to open the dashboard in your browser.

## Where things live

The running copy lives in `~/.outfit-picker` (macOS doesn't let background apps read the Desktop).

- `~/.outfit-picker/data/db.json`: your clothes, profile, history and favorites
- `~/.outfit-picker/data/assets/`: your photos
- `~/.outfit-picker/logs/server.log`: the server log, if something goes wrong

Back up `~/.outfit-picker/data` to keep your wardrobe. Delete it to start fresh.

## Photos

Every photo goes through four steps, shown at the top of **Closet**:

1. **Read**: Claude Haiku works out what the item is, its true colour, pattern and prints, and turns sideways or upside-down photos the right way up. Your original file is never changed.
2. **Check details**: go through each item and fix anything wrong. Folded shirts ask you for full or half sleeve. Nothing is rebuilt until you press **Looks right**.
3. **Rebuild**: an image model on your Mac redraws the item as a clean photo, and its colour is corrected to the one you confirmed. **Use my real photo** keeps your own photo with the background removed instead. If that can't be cut out cleanly, it's rebuilt.
4. **Review**: Haiku compares each new photo with yours, and tries again up to 3 times if the colour, type, sleeves or print is wrong. Each retry is told exactly what was drawn and what it should be, including the colour. Photos that pass go straight into your closet. Only ones Haiku rejects wait here for you. To redo any photo, open the item and press **Rebuild photo**.

Reading and rebuilding run in the app's background service, so you can close the page.

**Find shop photos** asks Claude to find the same item in online shops. You pick which ones to use.

## Notes

- Tagging, outfit picks, analysis and suggestions run through Claude Code (`claude -p`) signed in to your **second** Claude account, kept separately in `~/.claude-account2`. If that account is signed out, the app uses your main account (`claude`, `~/.claude`) until you sign it in again. It doesn't switch when the second account reaches its usage limit. No API key is used. To use the second account yourself in Terminal, run `claude2`. Change `CLAUDE_MODEL` in `.env` to switch models (sonnet, opus, haiku).
- Weather comes from Open-Meteo (free, no key).
- The server only listens on your own computer (127.0.0.1), so other devices on your network can't open it.
