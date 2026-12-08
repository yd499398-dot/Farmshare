#!/usr/bin/env bash
# One-command publish: creates the GitHub repo, pushes the code, sets the API address and publishes release v1.0.0.
# Needs: git and the GitHub CLI (https://cli.github.com, then run `gh auth login` once).
# Usage:  bash scripts/publish.sh <repo-name> <your-render-api-url> [public|private]
set -euo pipefail

REPO="${1:-farmshare}"
API_URL="${2:-}"
VISIBILITY="${3:-public}"

if [ -z "$API_URL" ]; then echo "Usage: bash scripts/publish.sh <repo-name> https://YOUR-API.onrender.com [public|private]"; exit 1; fi
command -v gh  >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
command -v git >/dev/null || { echo "Install git first"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

OWNER="$(gh api user --jq .login)"
echo "Publishing as $OWNER/$REPO ($VISIBILITY)"

# Point README links at the real repository
sed -i.bak "s#YOUR_GITHUB_USERNAME/farmshare#$OWNER/$REPO#g" README.md && rm -f README.md.bak

[ -d .git ] || git init -b main
git add -A
git commit -m "FarmShare: secure marketplace web app + Android app" || true

gh repo create "$REPO" --"$VISIBILITY" --source=. --remote=origin --push
gh variable set VITE_API_URL --body "$API_URL" --repo "$OWNER/$REPO"

git tag -f v1.0.0
git push origin v1.0.0 --force

echo
echo "Done. The Android build takes about 5-8 minutes."
echo "Watch it:      https://github.com/$OWNER/$REPO/actions"
echo "Download page: https://github.com/$OWNER/$REPO/releases/latest"
echo "Direct APK:    https://github.com/$OWNER/$REPO/releases/latest/download/FarmShare.apk"
