#!/usr/bin/env bash
# Backs up and restores the Qdrant collection through its snapshot API, which is consistent while
# the service is running. Copying the storage folder of a live database is not.
#
#   scripts/snapshot.sh backup
#   scripts/snapshot.sh restore <file>
set -euo pipefail
cd "$(dirname "$0")/.."

setting() { # value of a variable: environment first, then .env, then the default
	local value="${!1:-}"
	if [ -z "$value" ] && [ -f .env ]; then value="$(sed -n "s/^$1=//p" .env | tail -n 1)"; fi
	printf '%s' "${value:-${2:-}}"
}

url="$(setting QDRANT_URL http://localhost:6333)"
collection="$(setting QDRANT_COLLECTION knowledge_base)"
api_key="$(setting QDRANT_API_KEY)"
endpoint="${url%/}/collections/$collection/snapshots"

# The key goes through a file descriptor, so it does not show up in the process list.
request() { curl --fail --silent --show-error --config <(printf 'header = "api-key: %s"\n' "$api_key") "$@"; }

backup() {
	mkdir -p backups
	# Not local: the trap runs after the function has returned.
	file="backups/qdrant_$(date +%Y%m%d_%H%M%S).snapshot"
	name="$(request -X POST "$endpoint?wait=true" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
	[ -n "$name" ] || { echo "Qdrant did not return a snapshot." >&2; exit 1; }

	# The server keeps its own copy, which would pile up in the volume.
	trap 'rm -f "$file.part"; request -X DELETE "$endpoint/$name" >/dev/null' EXIT
	request --output "$file.part" "$endpoint/$name"
	mv "$file.part" "$file"
	echo "Saved $file"
}

restore() {
	local file="${1:-}" answer
	[ -f "$file" ] || { echo "Usage: make restore FILE=backups/<name>.snapshot" >&2; exit 1; }
	echo "This replaces everything in \"$collection\" at $url with $file."
	read -r -p "Type the collection name to continue: " answer
	[ "$answer" = "$collection" ] || { echo "Cancelled."; exit 1; }
	# The server stores the uploaded file next to its own snapshots.
	uploaded="$(basename "$file")"
	trap 'request -X DELETE "$endpoint/$uploaded" >/dev/null' EXIT
	# `priority=snapshot` makes the snapshot win over what is stored now.
	request -X POST "$endpoint/upload?priority=snapshot&wait=true" -F "snapshot=@$file" >/dev/null
	echo "Restored $file"
}

case "${1:-}" in
	backup) backup ;;
	restore) restore "${2:-}" ;;
	*) echo "Usage: $0 backup | restore <file>" >&2; exit 1 ;;
esac
