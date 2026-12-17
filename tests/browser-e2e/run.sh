#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
export NODE_ENV=test
umask 077
exec node node_modules/playwright/cli.js test -c tests/browser-e2e/playwright.config.ts "$@"
