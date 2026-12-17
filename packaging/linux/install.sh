#!/bin/sh
set -eu
umask 077
bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec "$bundle/runtime/node" "$bundle/manage.mjs" install "$@"
