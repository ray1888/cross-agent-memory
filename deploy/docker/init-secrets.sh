#!/bin/sh
set -eu

secret_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/secrets"
umask 077
mkdir -p "$secret_dir"

for account in vestige-shared vestige-cross-agent-memory gateway-shared gateway-cross-agent-memory; do
  path="$secret_dir/$account"
  if [ ! -s "$path" ]; then
    openssl rand -hex 32 > "$path"
    chmod 600 "$path"
    printf 'created %s\n' "$path"
  else
    printf 'kept existing %s\n' "$path"
  fi
done
