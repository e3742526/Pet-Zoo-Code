#!/usr/bin/env bash
# Runs in the container that run-docker.mjs starts. Arguments go to Playwright.
# Stdin is the NUL-separated list of repository files to test.
#
# The host's node_modules can hold packages for another operating system, so the
# tests run on a copy of the source with its own Linux dependencies.
set -euo pipefail

host=/host
repo=/visual/repo
export COREPACK_HOME=/visual/corepack
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export HUSKY=0

mkdir -p "$repo"

# All runs share one volume. Let only one run use it at a time.
exec 9>/visual/lock
flock 9

# Keep the installed dependencies. Remove other files, so deleted source does not stay.
find "$repo" -name node_modules -prune -o ! -type d -exec rm -f {} +
tar -C "$host" --null --no-recursion -T - -cf - | tar -C "$repo" --no-same-owner -xf -

# Playwright starts Vite with `pnpm`, so `pnpm` must be on PATH.
corepack enable
cd "$repo"
pnpm install --frozen-lockfile --store-dir /visual/store

cd "$repo/webview-ui"
rm -rf playwright-report test-results coverage-ct
touch /visual/started

status=0
pnpm exec playwright test -c playwright-ct.config.ts "$@" || status=$?

# Write to the host as the host user, so that user owns the files.
as_host() {
	setpriv --reuid="$HOST_UID" --regid="$HOST_GID" --clear-groups "$@"
}

for output in playwright-report test-results coverage-ct; do
	as_host rm -rf "$host/webview-ui/$output"
	if [ -e "$output" ]; then
		as_host cp -R "$output" "$host/webview-ui/$output"
	fi
done

# Copy only the baselines that this run wrote.
find src -path '*/__screenshots__/*.png' -newer /visual/started -print0 |
	while IFS= read -r -d '' image; do
		as_host mkdir -p "$host/webview-ui/$(dirname "$image")"
		as_host cp "$image" "$host/webview-ui/$image"
		echo "Wrote webview-ui/$image"
	done

exit "$status"
