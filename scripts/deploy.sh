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
  git pull --ff-only
  NEW=$(git rev-parse HEAD)
fi
if [ "$OLD" = "$NEW" ]; then
  echo "Already up to date ($NEW). Nothing to deploy."
  exit 0
fi

CHANGED=$(git diff --name-only "$OLD" "$NEW")
changed() { grep -qE "$1" <<<"$CHANGED"; }

# Dependencies first: a restart on top of missing packages would crash-loop.
for pkg in backend frontend "Meet Scheduler"; do
  if changed "^${pkg}/package(-lock)?\.json$"; then
    run npm --prefix "$pkg" install --no-audit --no-fund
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
  # Keep the previous chunks so already-open tabs can still lazy-load them.
  if [ -d frontend/.next/static ]; then
    run cp -an frontend/.next/static/. frontend/.next-build/static/
  fi
fi

if changed '^backend/'; then
  echo "== backend: restarting (sessions are in Postgres; nobody is signed out)"
  run pm2 restart whatsapp-backend
fi

if changed '^frontend/'; then
  echo "== frontend: switching to the new build"
  run rm -rf frontend/.next-prev
  if [ -d frontend/.next ]; then run mv frontend/.next frontend/.next-prev; fi
  run mv frontend/.next-build frontend/.next
  run pm2 restart portal-frontend
fi

if changed '^Meet Scheduler/'; then
  echo "== meet-scheduler: restarting"
  run pm2 restart meet-scheduler
fi

if changed '^ecosystem\.config\.cjs$'; then
  echo "NOTE: ecosystem.config.cjs changed; pm2 restart does not re-read it. Apply it by hand:"
  echo "      pm2 startOrReload ecosystem.config.cjs"
fi

echo "Deployed $OLD -> $NEW"
echo "Check: pm2 logs whatsapp-backend --lines 100   (boot_* phases, then wa_connected)"
echo "Undo the frontend build: mv frontend/.next frontend/.next-bad && mv frontend/.next-prev frontend/.next && pm2 restart portal-frontend"
