#!/bin/bash
# VibeShare installation script
# Server files: /mnt/server
# Csak a kódot tölti le. A deploy/supervisor.js az első indításkor telepíti, teszteli és elindítja
# a release-t, utána pedig minden push-t magától deployol. Újratelepítés csak a checkout resetjéhez kell.
set -e

apt-get update -qq
apt-get install -y -qq git ca-certificates > /dev/null

REPO="${GIT_REPO:-https://github.com/MarkVebeer/VibeShare.git}"
BRANCH="${GIT_BRANCH:-main}"

mkdir -p /mnt/server
cd /mnt/server
git config --global --add safe.directory /mnt/server

if [ -d .git ]; then
    echo "Updating existing VibeShare checkout from ${REPO} (${BRANCH})"
    git remote set-url origin "${REPO}"
    git fetch --unshallow origin "${BRANCH}" 2>/dev/null || git fetch origin "${BRANCH}"
    git reset --hard FETCH_HEAD
else
    echo "Cloning VibeShare from ${REPO} (${BRANCH})"
    rm -rf /tmp/vibeshare
    git clone --branch "${BRANCH}" "${REPO}" /tmp/vibeshare
    cp -a /tmp/vibeshare/. /mnt/server/
    rm -rf /tmp/vibeshare
fi

# A release-ek a releases/<commit> mappában épülnek, a gyökérben nincs szükség függőségekre.
rm -rf node_modules

test -f deploy/supervisor.js

echo "-----------------------------------------"
echo "VibeShare installation completed"
echo "Press Start: the first start installs and tests the app (a few seconds)."
echo "-----------------------------------------"
