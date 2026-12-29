#!/usr/bin/env bash
# Updates the service to a new release. The repository goes to the tag by a fast-forward merge,
# after a backup of the collection and of the keys; the image is rebuilt while the old service
# runs, and the new one is brought up. Any failure or signal after the merge goes back to the old
# version, with the service up again. It never writes .env, never touches the volumes and never
# runs `docker compose down -v`.
#
#   scripts/update.sh [<tag>] [--yes]
#
# The whole script is functions and the call of main is the last line: bash has read all of it
# before the merge replaces this file. The functions shared with the launcher, in
# scripts/check-update.sh, are sourced at the start, before the merge too.
set -euo pipefail
cd "$(dirname "$0")/.."
# The shared functions: read now, whatever the update does to the files below.
. scripts/check-update.sh

fail() { printf 'update: %s\n' "$*" >&2; exit 1; }

# --- The state ------------------------------------------------------------------------------------
# Set by main, read by the functions: the tag to update to, the answer of the question, the
# version installed, the lock, the old commit, whether the up had begun, and the backup paths.
tag=""
yes=false
current=""
lockdir=""
old_sha=""
up_started=false
backup_list=""

# --- The arguments -------------------------------------------------------------------------------

parse_args() {
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--yes) yes=true ;;
			-*) fail "unknown option: $1. Usage: fullrag update [<tag>] [--yes]" ;;
			*)
				[ -z "$tag" ] || fail "usage: fullrag update [<tag>] [--yes]"
				tag="$1"
				;;
		esac
		shift
	done
}

# --- The lock ---------------------------------------------------------------------------------------
# One update at a time: a lock made with mkdir under the git dir, removed by a trap when the script
# ends. A stale lock, whose pid is dead, is taken over.
acquire_lock() {
	lockdir="$(git rev-parse --git-dir)/fullrag-update.lock"
	if ! mkdir "$lockdir" 2>/dev/null; then
		local pid
		pid="$(cat "$lockdir/pid" 2>/dev/null || true)"
		if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
			fail "another update is running (pid $pid); try again when it ends"
		fi
		# A stale lock: its process is dead, or it never wrote the pid. It is taken over.
		rm -rf "$lockdir"
		mkdir "$lockdir" 2>/dev/null || fail "cannot take the lock $lockdir; is another update starting?"
	fi
	printf '%s' "$$" >"$lockdir/pid"
	# The lock goes away with the script, whatever the way out.
	trap 'rm -rf "$lockdir"' EXIT
}

# --- The fetch ---------------------------------------------------------------------------------------
# The tag and, by tag following, the release tags in between, from origin. GIT_TERMINAL_PROMPT=0:
# a fetch that would ask for credentials fails instead of waiting.
fetch_tag() {
	GIT_TERMINAL_PROMPT=0 git fetch --quiet origin tag "$1"
}

# --- The show ---------------------------------------------------------------------------------------

setting_names() { # .env.example on stdin: the names of its settings, sorted
	sed -nE 's/^([A-Z_]+)=.*/\1/p' | sort
}

# The settings in the new .env.example that the current one does not have, by name.
new_settings() {
	local current_example="" new_example="" current_names new_names added
	if [ -f .env.example ]; then current_example="$(cat .env.example)"; fi
	new_example="$(git show "$tag:.env.example" 2>/dev/null || true)"
	current_names="$(printf '%s\n' "$current_example" | setting_names)"
	new_names="$(printf '%s\n' "$new_example" | setting_names)"
	added="$(comm -13 <(printf '%s\n' "$current_names") <(printf '%s\n' "$new_names") | paste -sd ' ' -)"
	printf '%s' "$added"
}

# The releases between the installed version and the tag, oldest first: the tags reachable from
# the tag but not from HEAD, sorted by version. Their notes come from the annotated tags — text
# from the network: control characters other than newline and tab are removed, so an escape
# sequence cannot reach the terminal. The C1 controls too (U+0080 to U+009F, in UTF-8 the bytes
# C2 80 to C2 9F): some terminals obey U+009B as an escape sequence. They go as the whole
# two-byte sequences, never as the single bytes, which are UTF-8 continuations of accented
# letters and dashes: those stay.
show_releases() {
	local t raw contents title body
	# The pattern of the C1 sequences, as bytes: the shell's printf writes them (\302 is C2),
	# and awk removes every match of it, in the C locale, so the range is bytewise.
	local c1
	c1="$(printf '\302[\200-\237]')"
	while IFS= read -r t; do
		if [ -z "$t" ]; then continue; fi
		raw="$(git tag -l --format='%(contents)' "$t")"
		contents="$(
			printf '%s\n' "$raw" |
				LC_ALL=C tr -d '\001-\010\013-\037\177' |
				LC_ALL=C awk -v c1="$c1" '{ gsub(c1, ""); print }'
		)"
		if [ -z "$contents" ]; then
			printf '\n%s\n' "$t"
			continue
		fi
		title="$(printf '%s\n' "$contents" | sed -n '1p')"
		body="$(printf '%s\n' "$contents" | sed -n '2,$p' | sed '/./,$!d')"
		printf '\n%s — %s\n' "$t" "$title"
		if [ -n "$body" ]; then printf '\n%s\n' "$body"; fi
	done < <(git tag --list 'v[0-9]*' --merged "$tag" --no-merged HEAD --sort=v:refname |
		grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$')
}

show_update() {
	printf 'Update: v%s -> %s\n' "$current" "$tag"
	show_releases
	local added
	added="$(new_settings)"
	if [ -n "$added" ]; then
		printf '\nNew settings in .env.example: %s\n' "$added"
	fi
}

# --- The question -------------------------------------------------------------------------------

confirm() {
	local answer=""
	read -r -p "Update to $tag? A backup is saved first. [y/N] " answer || answer=""
	case "$answer" in
		[Yy] | [Yy][Ee][Ss]) return 0 ;;
	esac
	printf 'Cancelled; nothing was changed.\n'
	exit 0
}

# --- The backup -------------------------------------------------------------------------------------

saved_paths() { # $1 = the backup output: the paths it saved, joined with ", "
	local line result=""
	while IFS= read -r line; do
		if [ -z "$line" ]; then continue; fi
		if [ -z "$result" ]; then result="$line"; else result="$result, $line"; fi
	done < <(printf '%s\n' "$1" | sed -nE 's/^Saved (.*)$/\1/p')
	printf '%s' "$result"
}

run_backup() {
	local output
	if ! output="$(bash scripts/snapshot.sh backup --strict 2>&1)"; then
		printf '%s\n' "$output" >&2
		fail "the backup failed; nothing was changed"
	fi
	printf '%s\n' "$output"
	backup_list="$(saved_paths "$output")"
}

# --- The way back -------------------------------------------------------------------------------

rollback() { # $1 = what failed, $2 = the exit code: goes back to the old version
	local what="$1" code="$2"
	# Signals are ignored until the way back ends: a second interrupt must not stop it half
	# done.
	trap '' INT TERM HUP
	if ! git reset --keep "$old_sha"; then
		printf 'update: %s. Going back failed; do it by hand:\n' "$what" >&2
		printf '  git reset --keep %s\n' "$old_sha" >&2
		if [ "$up_started" = true ]; then
			printf '  docker compose up -d --build --wait --wait-timeout 180\n' >&2
		fi
		exit 1
	fi
	if [ "$up_started" = true ] && ! docker compose up -d --build --wait --wait-timeout 180; then
		printf 'update: %s. The code is back, but the service is not up. Do it by hand:\n' "$what" >&2
		printf '  docker compose up -d --build --wait --wait-timeout 180\n' >&2
		exit 1
	fi
	printf 'update: %s. The previous version is back.\n' "$what" >&2
	if [ -n "$backup_list" ]; then
		printf 'update: Backup: %s\n' "$backup_list" >&2
	fi
	exit "$code"
}

# --- The main ------------------------------------------------------------------------------------

main() {
	parse_args "$@"

	# Before the merge, Ctrl+C just leaves: nothing was changed. From the merge on, any failure
	# or signal goes back to the old version; the traps are set below.
	trap 'exit 130' INT
	trap 'exit 143' TERM
	trap 'exit 129' HUP

	# Without a terminal the question cannot be asked: --yes is required.
	if [ "$yes" != true ] && [ ! -t 0 ]; then
		fail "without a terminal, pass --yes to update"
	fi

	if [ -z "$tag" ]; then
		tag="$(latest_release_tag)" ||
			fail "could not find the latest release: check the connection, or pass a tag"
	fi

	if ! [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
		fail "\"$tag\" is not a release tag: it must look like v0.0.0"
	fi

	current="$(package_version)" || fail "could not read the version from package.json"
	local ordering
	ordering="$(version_cmp "$tag" "$current")"
	if [ "$ordering" = 0 ]; then
		printf 'Already up to date: %s.\n' "$tag"
		exit 0
	fi
	if [ "$ordering" = "-1" ]; then
		fail "$tag is not newer than the installed version ($current)"
	fi

	# Tracked files changed: the merge would mix them with the update. Untracked files are fine:
	# git itself refuses to overwrite them.
	if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
		fail "there are uncommitted changes; commit or discard them first"
	fi

	acquire_lock

	# The tag must be local to be checked and merged: fetch it and, by tag following, the release
	# tags in between.
	if ! git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null 2>&1; then
		fetch_tag "$tag" || fail "could not fetch $tag from origin"
	fi
	# HEAD must be an ancestor of the tag: the update takes the repository to the tag without
	# losing commits of its own, or of another branch.
	git merge-base --is-ancestor HEAD "$tag" ||
		fail "HEAD is not an ancestor of $tag: it has commits of its own, or is on another branch"

	show_update

	if [ "$yes" != true ]; then
		confirm
	fi

	run_backup

	old_sha="$(git rev-parse HEAD)"
	# The merge is the point of no return: from here on, any failure or signal goes back.
	trap 'rollback "the update was interrupted" 130' INT
	trap 'rollback "the update was interrupted" 143' TERM
	trap 'rollback "the update was interrupted" 129' HUP
	git merge --ff-only "$tag" || fail "the merge to $tag failed; nothing was changed"

	docker compose build || rollback "the build failed" 1

	up_started=true
	# The wait is bounded: a version that crashes at boot restarts for ever (restart:
	# unless-stopped) and the wait could never end, so the way back would never run.
	docker compose up -d --wait --wait-timeout 180 ||
		rollback "bringing the new version up failed" 1

	printf 'Updated to %s.\n' "$tag"
	if [ -n "$backup_list" ]; then
		printf 'Backup: %s\n' "$backup_list"
	fi
}

main "$@"; exit $?