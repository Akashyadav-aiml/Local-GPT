#!/usr/bin/env bash
# Deploy what was pushed, on the live VPS (/root/4xbo-chat), without signing
# anyone out:
#
#   scripts/deploy.sh                # pull, then rebuild/restart only what changed
#   scripts/deploy.sh --dry-run      # show what it would do
#   scripts/deploy.sh --since <rev>  # the tree was already pulled by hand: deploy
#                                    # everything that changed since <rev>
#
# Why nobody is signed out:
#  - Portal sessions are rows in Postgres (auth_sessions) behind a 400-day
#    cookie, Credentials vault sessions are rows too (credential_vault_sessions),
#    and Meet Scheduler keeps its own in SQLite. A restart loses none of them.
#  - While the backend restarts, AuthGate keeps retrying /api/auth/me instead of
#    sending people to /login, and Socket.IO reconnects by itself.
#  - The frontend is built into .next-build while `next start` keeps serving
#    .next, then the two are swapped and the app restarts (a few seconds instead
#    of the whole build). The old build's /_next/static files are carried over,
#    so tabs opened before the deploy can still load their code.
#
# What users still notice: the backend restart drops the WhatsApp connection
# for the time it takes to boot, and pages wait a few seconds on reload.
set -euo pipefail

DRY=0
SINCE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --since) SINCE="${2:?--since needs a commit}"; shift ;;
    *) echo "usage: $0 [--dry-run] [--since <rev>]" >&2; exit 2 ;;
  esac
  shift
done
run() { echo "+ $*"; [ "$DRY" = 1 ] || "$@"; }

cd "$(dirname "$0")/.."

# A deploy that failed after `git pull` (npm, build, restart) left the new
# code on disk but not running; running again would see "nothing to deploy".
# The commit it started from is kept here until a deploy finishes, so the
# next run picks up where it stopped.
PENDING=.deploy-pending
if [ -z "$SINCE" ] && [ -s "$PENDING" ]; then
  SINCE=$(cat "$PENDING")
  echo "Resuming the unfinished deploy from $SINCE"
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "ERROR: tracked files have local edits; commit or stash them first:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

OLD=$(git rev-parse "${SINCE:-HEAD}")
if [ "$DRY" = 1 ]; then
  # Nothing is pulled in a dry run: compare against the upstream instead.
  git fetch -q
  NEW=$(git rev-parse '@{u}')
else
  echo "$OLD" >"$PENDING"
  trap 'echo "DEPLOY FAILED. Fix the error above, then run scripts/deploy.sh again; it resumes from $OLD." >&2' ERR
  git pull --ff-only
  NEW=$(git rev-parse HEAD)
fi
if [ "$OLD" = "$NEW" ]; then
  [ "$DRY" = 1 ] || rm -f "$PENDING"
  echo "Already up to date ($NEW). Nothing to deploy."
  exit 0
fi

CHANGED=$(git diff --name-only "$OLD" "$NEW")
changed() { grep -qE "$1" <<<"$CHANGED"; }

# Dependencies first: a restart on top of missing packages would crash-loop.
# `npm ci` installs exactly the committed lockfile and never rewrites it.
for pkg in backend frontend "Meet Scheduler"; do
  if changed "^${pkg}/package(-lock)?\.json$"; then
    run npm --prefix "$pkg" ci --no-audit --no-fund
  fi
done

# Build first (users notice nothing), then restart the backend, then swap in
# the new frontend, so new pages and new API routes go live seconds apart.
if changed '^frontend/'; then
  echo "== frontend: building beside the live one"
  run rm -rf frontend/.next-build
  # Reuse the build cache so the side build is as fast as an in-place one.
  if [ -d frontend/.next/cache ]; then
    run mkdir -p frontend/.next-build
    run cp -a frontend/.next/cache frontend/.next-build/cache
  fi
  run env NODE_ENV=production NEXT_DIST_DIR=.next-build npm --prefix frontend run build
  # Keep the previous chunks so already-open tabs can still lazy-load them,
  # but only for a week (cp -a keeps their old mtimes), so static/ can't grow
  # forever across deploys.
  if [ -d frontend/.next/static ]; then
    run cp -an frontend/.next/static/. frontend/.next-build/static/
    run find frontend/.next-build/static -type f -mtime +7 -delete
  fi
fi

if changed '^backend/'; then
  echo "== backend: restarting (sessions are in Postgres; nobody is signed out)"
  run pm2 restart whatsapp-backend
fi

if changed '^frontend/'; then
  echo "== frontend: switching to the new build"
  # Stop first, so the old server never loads chunks from the new tree.
  run pm2 stop portal-frontend
  run rm -rf frontend/.next-prev
  if [ -d frontend/.next ]; then run mv frontend/.next frontend/.next-prev; fi
  run mv frontend/.next-build frontend/.next
  run pm2 start portal-frontend
fi

if changed '^Meet Scheduler/'; then
  echo "== meet-scheduler: restarting"
  run pm2 restart meet-scheduler
fi

if changed '^ecosystem\.config\.cjs$'; then
  echo "NOTE: ecosystem.config.cjs changed; pm2 restart does not re-read it. Apply it by hand:"
  echo "      pm2 startOrReload ecosystem.config.cjs"
fi

# Download Apps (/apps): publish the installers in releases/ unless the page
# already offers them. Idempotent, so it runs on every deploy; a failure here
# leaves the running app alone and only warns.
echo "== Download Apps: publishing releases/"
run bash scripts/publish-app-file.sh --releases ||
  echo "WARNING: publishing releases/ to Download Apps failed; rerun: bash scripts/publish-app-file.sh --releases" >&2

[ "$DRY" = 1 ] || rm -f "$PENDING"
echo "Deployed $OLD -> $NEW"
echo "Check: pm2 logs whatsapp-backend --lines 100   (boot_* phases, then wa_connected)"
echo "Undo the frontend build: mv frontend/.next frontend/.next-bad && mv frontend/.next-prev frontend/.next && pm2 restart portal-frontend"
