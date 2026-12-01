#!/bin/bash
# VibeShare installation script
# Server files: /mnt/server
# This only fetches the code. deploy/supervisor.js installs, tests and starts a release on first start
# and deploys every push on its own afterwards, so a reinstall is only needed to reset the checkout.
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

# Releases are built in releases/<commit>; dependencies in the root are not used.
rm -rf node_modules

test -f deploy/supervisor.js

echo "-----------------------------------------"
echo "VibeShare installation completed"
echo "Press Start: the first start installs and tests the app (a few seconds)."
echo "-----------------------------------------"
