#!/bin/sh
# Node 24 and the Firebase CLI. No project credentials or partner tokens are needed.
set -eu
root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
cd "$root"
node --permission --allow-fs-read=. --test --test-isolation=none 'services/**/*.test.mjs' 'tests/*.test.mjs'
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export RMZ_LOCAL_ROOT="$root"
cd "$scratch"
unset GOOGLE_APPLICATION_CREDENTIALS FIREBASE_TOKEN FIREBASE_CONFIG FIREBASE_AUTH_EMULATOR_HOST
firebase emulators:exec --only auth --project demo-rmz-campus --non-interactive \
  --config "$root/config/firebase-emulator.json" 'node "$RMZ_LOCAL_ROOT/tests/firebase-auth.mjs"'
