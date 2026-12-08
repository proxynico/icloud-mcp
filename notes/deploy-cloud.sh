#!/bin/sh
# Deploy committed source with this installation's exact HTTPS host in the provider grant.
set -eu
: "${1:?Usage: notes/deploy-cloud.sh EXECUTOR_APP_ID NOTES_HOST[:PORT]}" "${2:?Missing Notes host}"
case "$2" in *[!a-zA-Z0-9.:-]*|.*|-*|*:|*..*) echo 'Invalid Notes host' >&2; exit 1;; esac
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cd "$(git rev-parse --show-toplevel)"
git archive --format=tar -o "$stage/source.tar" HEAD
mkdir "$stage/app"
tar -xf "$stage/source.tar" -C "$stage/app"
printf '{"host":"%s"}\n' "$2" > "$stage/app/src/notes-host.json"
executor apps deploy --app "$1" --files "$stage/app" --message "iCloud $(git rev-parse --short HEAD)"
