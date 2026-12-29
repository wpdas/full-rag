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
# version installed, the lock, the old commit, whether the build and the up had begun, the image
# of the running service, the log of the commands that run apart, the backup paths.
tag=""
yes=false
current=""
lockdir=""
update_log=""
old_sha=""
build_started=false
up_started=false
old_image_id=""
old_image_name=""
detached_pid=""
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
# ends. A stale lock, whose owner is gone, is taken over — unless it holds the record of an update
# that did not finish, which is reported and kept.

# The age of a directory, in seconds: 0 when it cannot be read. The modification time is asked of
# three tools, in order, and the first that answers with a number wins: date -r (GNU and the BSD
# dates that have it), stat -f %m (macOS), stat -c %Y (GNU).
dir_age_seconds() { # $1 = the directory
	local t now
	now="$(date +%s)"
	for t in "$(date -r "$1" +%s 2>/dev/null || true)" \
		"$(stat -f %m "$1" 2>/dev/null || true)" \
		"$(stat -c %Y "$1" 2>/dev/null || true)"; do
		case "$t" in
			"" | *[!0-9]*) ;;
			*) printf '%s' "$((now - t))"; return 0 ;;
		esac
	done
	printf '%s' 0
}

# The lock is stale when its owner is gone: a dead pid, or no usable pid and a lock older than a
# minute — a lock without a pid may be an update starting, about to write it.
lock_is_stale() { # $1 = the lock dir
	local dir="$1" pid
	pid="$(cat "$dir/pid" 2>/dev/null || true)"
	if ! [[ "$pid" =~ ^[0-9]+$ ]]; then
		[ "$(dir_age_seconds "$dir")" -gt 60 ] && return 0
		return 1
	fi
	! kill -0 "$pid" 2>/dev/null
}

# A power loss (or a kill -9) between the merge and the end of `up` leaves the lock behind,
# with the old commit and the target tag written in it: the last update did not finish, and the
# service may still run the old version while the repository is already at the tag. The lock is
# the record: it stays, and the two ways out are printed — the lock goes away only with the
# command printed, the simplest that cannot loop.
report_unfinished() { # $1 = the lock dir of the update that did not finish
	local dir="$1" old target
	old="$(cat "$dir/old-sha" 2>/dev/null || true)"
	target="$(cat "$dir/target-tag" 2>/dev/null || true)"
	printf 'update: the last update did not finish: it went from %s to %s, and the machine went down (or the update was killed) before the service was back up.\n' "$old" "$target" >&2
	printf 'update: The repository is at %s and the service may still run the old version. Two ways out:\n' "$target" >&2
	printf 'update:   to finish the update:\n' >&2
	printf 'update:     docker compose up -d --build --wait --wait-timeout 180\n' >&2
	printf 'update:   to go back:\n' >&2
	printf 'update:     git reset --keep %s\n' "$old" >&2
	printf 'update:     docker compose up -d --build --wait --wait-timeout 180\n' >&2
	printf 'update: Do one of them; the versions match again when it ends. The lock is kept until then; remove it with:\n' >&2
	printf 'update:   rm -rf %s\n' "$dir" >&2
	exit 1
}

# Checked before anything that could say "Already up to date" with the old service running: a
# stale lock holding the old commit and the target tag is an update that did not finish.
check_unfinished_update() {
	local dir
	dir="$(git rev-parse --git-dir 2>/dev/null)/fullrag-update.lock"
	[ -d "$dir" ] || return 0
	lock_is_stale "$dir" || return 0
	[ -f "$dir/old-sha" ] && [ -f "$dir/target-tag" ] || return 0
	report_unfinished "$dir"
}

acquire_lock() {
	lockdir="$(git rev-parse --git-dir)/fullrag-update.lock"
	update_log="$lockdir.log"
	if ! mkdir "$lockdir" 2>/dev/null; then
		if ! lock_is_stale "$lockdir"; then
			local busy_pid
			busy_pid="$(cat "$lockdir/pid" 2>/dev/null || true)"
			if [ -n "$busy_pid" ]; then
				fail "another update is running (pid $busy_pid); try again when it ends"
			fi
			fail "another update is starting; try again when it ends"
		fi
		# A stale lock with the record of the last update: it did not finish. The lock
		# stays — it is the record — and the ways out are printed.
		if [ -f "$lockdir/old-sha" ] && [ -f "$lockdir/target-tag" ]; then
			report_unfinished "$lockdir"
		fi
		# A stale lock, whose process is dead or never wrote the pid: it is taken over.
		rm -rf "$lockdir"
		mkdir "$lockdir" 2>/dev/null || fail "cannot take the lock $lockdir; is another update starting?"
		printf '%s' "$$" >"$lockdir/pid"
		# The takeover is a race: read the pid again, and stop if it is not ours —
		# another update took the lock at the same time.
		local now_pid
		now_pid="$(cat "$lockdir/pid" 2>/dev/null || true)"
		if [ -n "$now_pid" ] && [ "$now_pid" != "$$" ]; then
			fail "another update took the lock at the same time; try again when it ends"
		fi
	else
		printf '%s' "$$" >"$lockdir/pid"
	fi
	# The lock goes away with the script, whatever the way out.
	trap 'rm -rf "$lockdir"' EXIT
}

# --- The fetch ---------------------------------------------------------------------------------------
# The tag and, by tag following, the release tags in between, from origin. GIT_TERMINAL_PROMPT=0:
# a fetch that would ask for credentials fails instead of waiting. The tag is fetched even when it
# exists here: a tag can be moved on origin, and the update must stop with git's message when it
# changed, never merge the old value.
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
# the tag, newer than the installed version, sorted by version. Only --merged is asked of git —
# git older than 2.29 refuses --merged together with --no-merged, and the notes would vanish in
# silence — and version_cmp filters the list by hand. Their notes come from the annotated tags —
# text from the network: control characters other than newline and tab are removed, so an escape
# sequence cannot reach the terminal. The C1 controls too (U+0080 to U+009F, in UTF-8 the bytes
# C2 80 to C2 9F): some terminals obey U+009B as an escape sequence. They go as the whole
# two-byte sequences, never as the single bytes, which are UTF-8 continuations of accented
# letters and dashes: those stay. The removal repeats until nothing changes: one match can end
# where the next begins — in the bytes C2 C2 9B 9B, a single pass removes the second sequence
# and leaves C2 9B, itself a C1 control, behind.
show_releases() {
	local t raw contents title body
	# The pattern of the C1 sequences, as bytes: the shell's printf writes them (\302 is C2),
	# and awk removes every match of it, in the C locale, so the range is bytewise.
	local c1
	c1="$(printf '\302[\200-\237]')"
	while IFS= read -r t; do
		if [ -z "$t" ]; then continue; fi
		# Only the releases newer than the installed version: the filter the --no-merged
		# of newer git would do, done by hand for git older than 2.29.
		if [ "$(version_cmp "$t" "$current")" != 1 ]; then continue; fi
		raw="$(git tag -l --format='%(contents)' "$t")"
		contents="$(
			printf '%s\n' "$raw" |
				LC_ALL=C tr -d '\001-\010\013-\037\177' |
				LC_ALL=C awk -v c1="$c1" '
					{ s = $0; n = gsub(c1, "", s); while (n > 0) { n = gsub(c1, "", s) } print s }'
		)"
		if [ -z "$contents" ]; then
			printf '\n%s\n' "$t"
			continue
		fi
		title="$(printf '%s\n' "$contents" | sed -n '1p')"
		body="$(printf '%s\n' "$contents" | sed -n '2,$p' | sed '/./,$!d')"
		printf '\n%s — %s\n' "$t" "$title"
		if [ -n "$body" ]; then printf '\n%s\n' "$body"; fi
	done < <(git tag --list 'v[0-9]*' --merged "$tag" --sort=v:refname |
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

# --- Running apart -------------------------------------------------------------------------------
# The merge, and every git and docker command of the way back, run here: where the terminal's
# signals do not reach. A second Ctrl+C — the terminal's signal goes to the foreground process
# group only — must not cancel them half done: docker compose installs its own handler, and a
# compose cancelled mid-up leaves the service down. Each command runs in its own process group
# (set -m, a background job, wait, set +m), with stdin from /dev/null and the output to a log in
# the git dir, printed when it fails. A trapped signal makes wait return early: wait again until
# the job has ended.
run_detached() { # $1 = the log file; the rest: the command. Returns the code of the command.
	local log="$1" pid status
	shift
	set -m
	"$@" </dev/null >>"$log" 2>&1 &
	pid=$!
	detached_pid="$pid"
	set +m
	status=0
	while :; do
		status=0
		wait "$pid" || status=$?
		# Bash forgot the job: there is nothing more to wait for.
		[ "$status" -eq 127 ] && break
		# The job ended, or a trapped signal cut the wait short: wait again while the job
		# is still there.
		kill -0 "$pid" 2>/dev/null || break
	done
	if [ "$status" -ne 0 ]; then
		cat "$log" >&2 || :
	fi
	return "$status"
}

# The image of the running service, so the way back brings it back without the registry: its id,
# and the name the compose file gives it. Best effort — without them the way back rebuilds.
record_running_image() {
	local container
	container="$(docker compose ps -q rag-api 2>/dev/null)" || container=""
	[ -n "$container" ] || return 0
	old_image_id="$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null)" || old_image_id=""
	old_image_name="$(docker inspect -f '{{.Config.Image}}' "$container" 2>/dev/null)" ||
		old_image_name=""
}

# --- The way back -------------------------------------------------------------------------------

print_backup() { # the backup paths, for every message of the way back
	if [ -n "$backup_list" ]; then
		printf 'update: Backup: %s\n' "$backup_list" >&2
	fi
}

rollback() { # $1 = what failed, $2 = the exit code: goes back to the old version
	local what="$1" code="$2"
	# The way back runs to its end whatever any command does, and whatever the terminal does:
	# signals are ignored until it ends, and a failed printf — a closed output — must not stop
	# it. It always ends in an exit.
	set +e
	trap '' INT TERM HUP PIPE QUIT
	printf 'update: %s\n' "$what" >&2
	printf 'update: Going back to the previous version. This may take a minute; wait for it to end.\n' >&2
	# A signal during the merge: the merge runs apart, in its own process group, and may still
	# be running. Let it end first, so the way back does not race with it; the checks below see
	# the state it left.
	if [ -n "$detached_pid" ] && kill -0 "$detached_pid" 2>/dev/null; then
		local merge_status=0
		while :; do
			merge_status=0
			wait "$detached_pid" || merge_status=$?
			kill -0 "$detached_pid" 2>/dev/null || break
		done
		detached_pid=""
	fi
	# Every git and docker command of the way back runs apart, like the merge.
	if ! run_detached "$update_log" git reset --keep "$old_sha"; then
		: # the check below says what happened
	fi
	# The code is back only when HEAD is the old commit and the tree is clean. A merge that
	# failed half way, or a reset that could not finish, leaves the files half updated: saying
	# "the previous version is back" then would be a lie. The script never runs --hard: the
	# tree was clean before the update, so the operator can.
	if [ "$(git rev-parse HEAD)" != "$old_sha" ] ||
		[ -n "$(git status --porcelain --untracked-files=no)" ]; then
		printf 'update: %s. The files are half updated; the way back did not finish.\n' "$what" >&2
		printf 'update: The tree was clean before the update. Do it by hand:\n' >&2
		printf '  git reset --hard %s\n' "$old_sha" >&2
		printf '  docker compose up -d --build --wait --wait-timeout 180\n' >&2
		print_backup
		exit "$code"
	fi
	# The service back on the old image, without the registry: tag the image the service ran
	# back to the name the compose file uses, then bring it up without a build; with a build
	# only when the tag or that up failed.
	local tag_ok=true
	if [ "$build_started" = true ]; then
		if [ -n "$old_image_id" ] && [ -n "$old_image_name" ]; then
			run_detached "$update_log" docker tag "$old_image_id" "$old_image_name" || tag_ok=false
		else
			tag_ok=false
		fi
	fi
	if [ "$up_started" = true ]; then
		local up_ok=false
		run_detached "$update_log" docker compose up -d --wait --wait-timeout 180 && up_ok=true
		if [ "$tag_ok" != true ] || [ "$up_ok" != true ]; then
			run_detached "$update_log" docker compose up -d --build --wait --wait-timeout 180 && up_ok=true
		fi
		if [ "$up_ok" != true ]; then
			printf 'update: %s. The code is back, but the service is not up. Do it by hand:\n' "$what" >&2
			printf '  docker compose up -d --build --wait --wait-timeout 180\n' >&2
			print_backup
			exit "$code"
		fi
	fi
	printf 'update: %s. The previous version is back.\n' "$what" >&2
	print_backup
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

	# An update that did not finish — a power loss between the merge and the end of `up` — is
	# reported before anything else, the "Already up to date" included.
	check_unfinished_update

	if [ -z "$tag" ]; then
		# The two reasons of a failure say it: the origin is not a GitHub repository, or
		# GitHub could not be reached. The origin address is never printed: it may hold a
		# token.
		local release_rc=0
		tag="$(latest_release_tag)" || release_rc=$?
		if [ "$release_rc" -ne 0 ]; then
			if [ "$release_rc" -eq 2 ]; then
				fail "origin is not a GitHub repository: pass a tag, or run the update from a GitHub clone"
			fi
			fail "could not reach GitHub: check the connection, or pass a tag"
		fi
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

	# The tag must be local to be checked and merged: fetch it — even when it exists here, a tag
	# can be moved on origin — and, by tag following, the release tags in between. When git
	# refuses because the tag changed, stop with its message.
	fetch_tag "$tag" || fail "could not fetch $tag from origin"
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
	# The merge is the point of no return: from here on, any failure or signal goes back. QUIT
	# and PIPE too, as INT: a closed output or a Ctrl-\ must not leave the update half done.
	trap 'rollback "the update was interrupted" 130' INT
	trap 'rollback "the update was interrupted" 143' TERM
	trap 'rollback "the update was interrupted" 129' HUP
	trap 'rollback "the update was interrupted" 131' QUIT
	trap 'rollback "the update was interrupted" 141' PIPE
	# The old commit and the target tag, in the lock dir, before the merge: if the machine goes
	# down between here and the end of `up`, the next run finds them and says the last update
	# did not finish, instead of "Already up to date" with the old service running.
	printf '%s' "$old_sha" >"$lockdir/old-sha"
	printf '%s' "$tag" >"$lockdir/target-tag"
	# The merge runs apart, where the terminal's signals do not reach, and its output goes to
	# the log: printed when it fails.
	: >"$update_log"
	if ! run_detached "$update_log" git merge --ff-only --no-overwrite-ignore "$tag"; then
		# A merge can fail half way: git writes the files, then cannot move the ref — a stale
		# lock on it, for example. The tree is not the old version any more, and saying
		# "nothing was changed" then would be a lie.
		if [ "$(git rev-parse HEAD)" = "$old_sha" ] &&
			[ -z "$(git status --porcelain --untracked-files=no)" ]; then
			fail "the merge to $tag failed; nothing was changed"
		fi
		printf 'update: the merge to %s failed with the files half updated.\n' "$tag" >&2
		printf 'update: The tree was clean before the update. Do it by hand:\n' >&2
		printf '  git reset --hard %s\n' "$old_sha" >&2
		printf '  docker compose up -d --build --wait --wait-timeout 180\n' >&2
		print_backup
		exit 1
	fi

	record_running_image

	build_started=true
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