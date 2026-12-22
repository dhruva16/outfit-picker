#!/bin/zsh -l
# Opens Outfit Picker in your browser. The app itself runs in the background (see install.sh).
PORT=$(grep -E '^PORT=' "$HOME/.outfit-picker/.env" 2>/dev/null | cut -d= -f2 | tr -d '[:space:]')
open "http://localhost:${PORT:-3000}"
