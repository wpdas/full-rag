#!/usr/bin/env bash
# Backs up and restores the Qdrant collection through its snapshot API, which is consistent while
# the service is running. Copying the storage folder of a live database is not. It also backs up
# the keys file, and can restore the keys from a backup.
#
#   scripts/snapshot.sh backup [--strict]
#   scripts/snapshot.sh restore <file>
#   scripts/snapshot.sh restore-keys <file>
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
	# With --strict, a backup that is not whole fails: the update that needs it stops.
	strict="${1:-}"
	mkdir -p backups
	# Not local: the trap runs after the function has returned.
	stamp="$(date +%Y%m%d_%H%M%S)"
	file="backups/qdrant_${stamp}.snapshot"
	name="$(request -X POST "$endpoint?wait=true" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
	[ -n "$name" ] || { echo "Qdrant did not return a snapshot." >&2; exit 1; }

	# The server keeps its own copy, which would pile up in the volume.
	trap 'rm -f "$file.part"; request -X DELETE "$endpoint/$name" >/dev/null' EXIT
	request --output "$file.part" "$endpoint/$name"
	mv "$file.part" "$file"
	echo "Saved $file"
	backup_keys "backups/keys_${stamp}.json" || exit 1
}

# The keys file is read through the program, inside the running container, and saved beside the
# snapshot with the same date. Without the API, or without a keys file, it says so; the documents
# are still backed up. With --strict, only a missing keys file is fine: the API not running, or
# the file not readable, fails the backup.
#
# The function is called as `backup_keys ... || exit 1`, and that context turns `set -e` off
# inside it: a failed chmod or mv would go unnoticed and it would say "Saved". Every step that
# must succeed ends the script itself, loudly, in both modes.
backup_keys() {
	local out="$1" rc=0
	docker compose exec -T rag-api node dist/cli/main.js keys export >"$out.part" 2>/dev/null || rc=$?
	case "$rc" in
		0)
			if [ ! -s "$out.part" ]; then
				rm -f "$out.part"
				echo "There is no keys file: the keys were not backed up." >&2
			else
				if ! chmod 600 "$out.part"; then
					rm -f "$out.part"
					echo "The keys file could not be made private." >&2
					exit 1
				fi
				if ! mv "$out.part" "$out"; then
					rm -f "$out.part"
					echo "The keys file could not be saved: $out" >&2
					exit 1
				fi
				echo "Saved $out"
			fi
			;;
		*)
			rm -f "$out.part"
			echo "The keys were not backed up: the API is not running, or the keys file could not be read." >&2
			if [ "$strict" = --strict ]; then
				return 1
			fi
			;;
	esac
	return 0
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
	echo "The API keys are not changed by restore."
}

# Replaces the API keys with a backup. The program validates the file from stdin and writes it
# with the lock and rename of the key store, so an invalid file changes nothing.
restore_keys() {
	local file="${1:-}" answer
	[ -f "$file" ] || { echo "Usage: make restore-keys FILE=backups/keys_<date>.json" >&2; exit 1; }
	echo "This replaces the API keys with $file."
	echo "Keys revoked after the backup was made may come back."
	read -r -p 'Type "restore keys" to continue: ' answer
	[ "$answer" = "restore keys" ] || { echo "Cancelled."; exit 1; }
	# `run --rm` starts the program even while the service keeps restarting, which is the case
	# the restore is for; the file goes in by redirection, not through a pipe of the script.
	docker compose run --rm -T --no-deps rag-api node dist/cli/main.js keys import <"$file"
	echo "Restored the keys from $file"
}

case "${1:-}" in
	backup) backup "${2:-}" ;;
	restore) restore "${2:-}" ;;
	restore-keys) restore_keys "${2:-}" ;;
	*) echo "Usage: $0 backup [--strict] | restore <file> | restore-keys <file>" >&2; exit 1 ;;
esac
