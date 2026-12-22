#!/bin/bash
# Stops Outfit Picker and removes the login service. Your clothes and photos in ~/.outfit-picker/data are kept.
LABEL="com.outfitpicker.server"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo
echo "  Outfit Picker is stopped and won't start at login."
echo "  Your data is still in ~/.outfit-picker/data"
echo
