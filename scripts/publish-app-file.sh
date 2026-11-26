#!/usr/bin/env bash
# Publish a native installer to the portal's /apps download page.
#
#   scripts/publish-app-file.sh windows /tmp/4XBO-Support_1.0.0_x64-setup.exe 1.0.0
#   scripts/publish-app-file.sh android /tmp/4xbo-support-1.0.0.apk 1.0.0
#   scripts/publish-app-file.sh --releases   # publish what releases/ holds
#
# The files are NOT part of the Next build: nginx serves them from
# $DEST at /app-files/, gated by auth_request -> /api/auth/me, and
# manifest.json tells the page what exists. So publishing a new build is a
# copy + a manifest edit — no rebuild, no restart.
#
# --releases publishes the newest releases/*.exe (windows) and releases/*.apk
# (android), taking the version from the file name, unless the manifest
# already lists that file. scripts/deploy.sh runs it on every deploy, so
# committing a new installer to releases/ and deploying is enough.
#
# Build them elsewhere: the Windows installer needs a Windows host (Tauri +
# MSVC + WebView2), the APK needs the Android SDK AND your signing keystore.
# An APK signed with a different key installs as a SEPARATE app and cannot
# upgrade what your users already have — always sign with the same key.
set -euo pipefail

DEST="${APP_FILES_DIR:-/var/www/4xbo-downloads}"
MANIFEST="$DEST/manifest.json"

if [ "${1:-}" = "--releases" ]; then
  REPO="$(cd "$(dirname "$0")/.." && pwd)"
  shopt -s nullglob
  for spec in "windows:exe" "android:apk"; do
    platform="${spec%%:*}"
    files=("$REPO"/releases/*."${spec#*:}")
    if [ ${#files[@]} -eq 0 ]; then
      echo "$platform: nothing in releases/"
      continue
    fi
    file="$(printf '%s\n' "${files[@]##*/}" | sort -V | tail -n1)"
    listed="$(python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get(sys.argv[2]) or {}).get("file",""))' "$MANIFEST" "$platform" 2>/dev/null | tr -d '\r' || true)"
    if [ "$listed" = "$file" ] && [ -f "$DEST/$file" ]; then
      echo "$platform: $file already published"
      continue
    fi
    version="$(grep -oE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$file" | head -n1 || true)"
    bash "$REPO/scripts/publish-app-file.sh" "$platform" "$REPO/releases/$file" "$version"
  done
  exit 0
fi

PLATFORM="${1:-}"
SRC="${2:-}"
VERSION="${3:-}"

usage() { echo "usage: $0 <windows|android> <file> [version]" >&2; exit 2; }
[ -n "$PLATFORM" ] && [ -n "$SRC" ] || usage
[ -f "$SRC" ] || { echo "ERROR: no such file: $SRC" >&2; exit 1; }

case "$PLATFORM" in
  windows) case "$SRC" in *.exe|*.msi) ;; *) echo "ERROR: windows expects .exe or .msi" >&2; exit 1;; esac ;;
  android) case "$SRC" in *.apk) ;; *) echo "ERROR: android expects .apk" >&2; exit 1;; esac ;;
  *) usage ;;
esac

BASENAME="$(basename "$SRC")"
SIZE="$(stat -c %s "$SRC")"
TODAY="$(date -u +%Y-%m-%d)"
[ "$SIZE" -gt 100000 ] || { echo "ERROR: ${SIZE}B looks too small to be an installer — refusing." >&2; exit 1; }

mkdir -p "$DEST"
# Copy to a temp name then rename, so a half-copied file is never downloadable.
install -m 0644 "$SRC" "$DEST/.incoming-$BASENAME"
mv -f "$DEST/.incoming-$BASENAME" "$DEST/$BASENAME"

[ -f "$MANIFEST" ] || echo '{"windows":null,"android":null}' > "$MANIFEST"
python3 - "$MANIFEST" "$PLATFORM" "$BASENAME" "$SIZE" "$TODAY" "$VERSION" <<'PY'
import json, sys, os, tempfile
man, platform, fname, size, today, version = sys.argv[1:7]
try:
    d = json.load(open(man))
except Exception:
    d = {}
old = (d.get(platform) or {}).get("file")
entry = {"file": fname, "size": int(size), "updatedAt": today}
if version:
    entry["version"] = version
d[platform] = entry
d.setdefault("windows", None); d.setdefault("android", None)
# Atomic swap: the page polls this file, so it must never be seen half-written.
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(man))
with os.fdopen(fd, "w") as f:
    json.dump(d, f, indent=2)
os.replace(tmp, man)
os.chmod(man, 0o644)
print(f"previous: {old or '(none)'}")
PY

echo "published: $PLATFORM -> $BASENAME ($(numfmt --to=iec "$SIZE"))"
echo "live at:   https://chat.4xbo.com/app-files/$BASENAME  (portal login required)"
echo "page:      https://chat.4xbo.com/apps"
echo
echo "NOTE: older installers are left on disk on purpose (rollback). Remove"
echo "      them by hand from $DEST once you are happy with the new build."
