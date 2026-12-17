#!/usr/bin/env bash
# Only run in an isolated Cloud Build worker. Credentials and real customer
# data are unnecessary. The optional device reports arrive in a separate volume.
set -euo pipefail
cd "$(dirname "$0")/../.."
target=${1:-verify}
if [[ -n "${2:-}" ]]; then target=release; fi
case "$target" in
  verify|release) ;;
  *) echo "Unknown RMZ build target" >&2; exit 2 ;;
esac

test "$(node -p 'process.versions.node')" = "$(cat .node-version)"
manager=$(node -p 'require("./package.json").packageManager')
[[ "$manager" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
npm install --global --no-audit --no-fund --ignore-scripts "$manager"
test "pnpm@$(pnpm --version)" = "$manager"
# PostgreSQL refuses to initialise as root. Use a disposable writable copy in
# the build worker. Never chown a checkout or mounted evidence directory.
if [[ "${RMZ_POSTGRES_BUILD:-}" == 1 ]]; then
  test "$EUID" = 0
  test -x "$PG16_BIN/initdb"
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  mkdir "$scratch/src" "$scratch/home"
  cp -a . "$scratch/src/"
  chown -R postgres:postgres "$scratch"
  cd "$scratch/src"
  export HOME="$scratch/home"
  gosu postgres pnpm install --frozen-lockfile
  ./node_modules/.bin/playwright install-deps chromium
  gosu postgres pnpm exec playwright install --only-shell chromium
  gosu postgres pnpm run "ci:$target"
  exit 0
fi
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps --only-shell chromium
pnpm run "ci:$target"
