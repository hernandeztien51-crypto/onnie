#!/data/data/com.termux/files/usr/bin/bash
# Installs Onnie in Termux. Put this file and onnie-*.tgz in the same folder, then: bash install-termux.sh
set -e
case ${PREFIX:-} in */com.termux/*) ;; *) echo "Run this inside the Termux app."; exit 1 ;; esac
cd "$(dirname "$0")"
tgz=$(ls onnie-*.tgz 2>/dev/null | sort -V | tail -1)
[ -n "$tgz" ] || { echo "onnie-*.tgz is not in this folder: $PWD"; exit 1; }
# The upgrade matters: with old system libraries Node installs but does not start.
apt-get update
apt-get -y -o Dpkg::Options::=--force-confold full-upgrade
apt-get -y -o Dpkg::Options::=--force-confold install nodejs-lts git ripgrep
npm install -g --no-audit --no-fund "./$tgz"
termux-fix-shebang "$(readlink -f "$PREFIX/bin/onnie")"
echo
echo "Installed Onnie $(onnie --version). Next:"
echo "  onnie             start (it helps you choose a model)"
echo "  onnie app         the touch-friendly window"
echo "  onnie setup codex use a subscription (or claude, gemini, copilot, opencode)"
