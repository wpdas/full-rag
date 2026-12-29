#!/usr/bin/env bash
# Updates the service to a new release. The repository goes to the tag by a fast-forward merge,
# after a backup of the collection and of the keys; the image is rebuilt while the old service
# runs, and the new one is brought up. Any failure or signal after the merge goes back to the old
# version, with the service up again. It never writes .env, never touches the volumes and never
# runs `docker compose down -v`.
#
#   scripts/update.sh [<tag>] [--yes]
#
# Two things live in the git dir: the lock ("an update is running now"), and the marker of the
# swap — `fullrag-update.unfinished`, written just before the merge ("a swap began and did not
# end"). The next run finds the marker and prints the way out by the real state of the repository.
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
# Set by main, read by the functions: the tag, the installed version, the git dir and what lives
# in it, the old commit, the old image and its second name, the signal caught during the merge.
tag=""
yes=false
current=""
gitdir=""
lockdir=""
marker=""
update_log=""
old_sha=""
up_started=false
build_started=false
old_image_id=""
old_image_name=""
saved_image=false
saved_image_name=""
detached_pid=""
signal_caught=""
signal_code=0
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

# --- The git dir ----------------------------------------------------------------------------------
# Outside a git repository there is nothing to update: say so, clearly, before anything else.
repo_git_dir() {
	gitdir="$(git rev-parse --git-dir 2>/dev/null)" ||
		fail "this is not a git repository: the update runs from a clone of the service"
	# Absolute, for the paths the update prints: the cd at the start put us in the repository.
	case "$gitdir" in /*) : ;; *) gitdir="$PWD/$gitdir" ;; esac
}

# --- The lock ---------------------------------------------------------------------------------------
# One update at a time: a lock made with mkdir under the git dir, removed by a trap when the
# script ends — and then only when the pid inside is ours. The lock is live when its pid exists —
# kill -0 says so, or the kill is refused for permission — and ps shows update.sh in its args: a
# pid reused by another program is not an update. A live pid whose ps fails or answers nothing is
# busy too — it cannot be judged dead. A dead or unrelated owner's lock is taken over, by an
# atomic mv to a unique name — only one process can win it; the pid inside the moved folder is
# then checked against the one judged, or the lock goes back. A lock without a pid may be an
# update starting, about to write it: it is busy while it is young.

dir_age_seconds() { # $1 = the directory: its age in seconds, 0 when it cannot be read. The time
	local t now # is asked of three tools, in order; the first that answers with a number wins
	now="$(date +%s)"
	for t in "$(date -r "$1" +%s 2>/dev/null || true)" "$(stat -f %m "$1" 2>/dev/null || true)" "$(stat -c %Y "$1" 2>/dev/null || true)"; do
		case "$t" in
			"" | *[!0-9]*) ;;
			*) printf '%s' "$((now - t))"; return 0 ;;
		esac
	done
	printf '%s' 0
}

lock_owner_is_live() { # $1 = the pid of the lock's owner: exists — kill -0 says so, or EPERM —
	local pid="$1" shown # and ps shows update.sh: a pid reused by another program is no update
	if ! kill -0 "$pid" 2>/dev/null; then
		[[ "$(kill -0 "$pid" 2>&1)" == *ermit* ]] || return 1
	fi
	# -ww: the whole command line, never truncated. A live pid whose ps fails or answers nothing
	# is busy, not dead: it cannot be judged.
	shown="$(ps -ww -p "$pid" -o args= 2>/dev/null)" || return 0
	[ -n "$shown" ] || return 0
	case "$shown" in
		*update.sh*) return 0 ;;
	esac
	return 1
}

acquire_lock() {
	lockdir="$gitdir/fullrag-update.lock"
	update_log="$gitdir/fullrag-update.lock.log"
	marker="$gitdir/fullrag-update.unfinished"
	if ! mkdir "$lockdir" 2>/dev/null; then
		local pid stale="$lockdir.takeover.$$"
		pid="$(cat "$lockdir/pid" 2>/dev/null || true)"
		if [[ "$pid" =~ ^[0-9]+$ ]]; then
			# A live update holds the lock; a pid reused by another program does not.
			lock_owner_is_live "$pid" &&
				fail "another update is running (pid $pid); the lock is at $lockdir"
		elif [ "$(dir_age_seconds "$lockdir")" -le 60 ]; then
			fail "another update is starting; the lock is at $lockdir"
		fi
		# The owner is gone — or the pid is a live program that is not an update: taken over.
		mv "$lockdir" "$stale" 2>/dev/null || fail "another update is taking the lock; try again"
		# The lock may have changed hands while it was being judged: the pid inside the moved
		# folder must be the one that was judged — or the lock goes back, and the update says
		# busy.
		if [ "$(cat "$stale/pid" 2>/dev/null || true)" != "$pid" ]; then
			mv "$stale" "$lockdir" 2>/dev/null || :
			fail "another update is taking the lock; try again"
		fi
		rm -rf "$stale"
		mkdir "$lockdir" 2>/dev/null || fail "another update is taking the lock; try again"
	fi
	printf '%s' "$$" >"$lockdir/pid"
	# The lock goes away with the script, when the pid inside is ours.
	trap '[ "$(cat "$lockdir/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$lockdir" || :' EXIT
}

# --- The marker -----------------------------------------------------------------------------------
# The marker of the swap is removed only at a full success, or after a way back that is verified —
# HEAD, clean tree, the service up when it had to be. Every other exit leaves it for the next run.

write_marker() { # the old commit and the target tag, written atomically
	local tmp="$marker.tmp.$$"
	{ printf '%s\n' "$old_sha"; printf '%s\n' "$tag"; } >"$tmp" && mv -f "$tmp" "$marker" && return 0
	rm -f "$tmp"
	return 1
}

# tree_is <sha>: true only when git exits 0, HEAD is that commit and the tree is clean.
tree_is() { # $1 = the commit or the tag
	local want st
	want="$(git rev-parse --quiet --verify "$1^{commit}" 2>/dev/null)" || return 1
	[ "$(git rev-parse HEAD 2>/dev/null)" = "$want" ] || return 1
	# A git status that fails is not a clean tree: its empty output must not pass for one.
	st="$(git status --porcelain --untracked-files=no)" || return 1
	[ -z "$st" ]
}

# The way out of a swap that did not end: each block starts with the cd to the repository and ends
# with the rm of the marker, so whichever one is run, it ends clean.
check_marker() {
	[ -f "$marker" ] || return 0
	local old target
	old="$(sed -n '1p' "$marker" 2>/dev/null || true)"
	target="$(sed -n '2p' "$marker" 2>/dev/null || true)"
	# A marker that cannot be read — or that holds a commit the repository does not know: say so,
	# and print only its path and the git status hint. It stays: the state is unknown.
	if ! [[ "$old" =~ ^[0-9a-fA-F]{7,64}$ ]] || ! [[ "$target" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
		! git rev-parse --quiet --verify "$old^{commit}" >/dev/null 2>&1; then
		printf 'update: the marker of the last update cannot be read: %s\nupdate: the state of the last update is unknown; check the repository with git status.\n' "$marker" >&2
		exit 1
	fi
	printf 'update: the last update did not finish: it went from %s to %s.\n' "$old" "$target" >&2
	if tree_is "$target"; then
		printf 'update: The repository is at %s, the tree is clean. Two ways out:\n' "$target" >&2
		printf 'update:   to finish:\n' >&2
		by_hand ""
		printf 'update:   to go back:\n' >&2
		by_hand "git reset --keep $old"
	elif tree_is "$old"; then
		printf 'update: The code is the old one, the tree is clean. One way out:\n' >&2
		by_hand ""
	else
		local st short
		if ! st="$(git status --porcelain --untracked-files=no 2>/dev/null)"; then
			printf 'update: the state of the tree is unknown: git status failed. The marker stays: %s\n' "$marker" >&2
			exit 1
		fi
		if [ -z "$st" ]; then
			# A clean tree with HEAD elsewhere: someone moved HEAD on purpose — the code is
			# neither the old commit nor the target: no reset, put the service in step.
			short="$(git rev-parse --short HEAD 2>/dev/null || printf '%s' HEAD)"
			printf 'update: The code is at %s, neither of the two: HEAD is elsewhere, the tree is clean. One way out: put the service up at the current code.\n' "$short" >&2
			by_hand ""
		else
			printf 'update: The repository is not clean: the tree has changes — git status shows new files that the update may have left.\n' >&2
			printf 'update: One way out: put the code and the service back to the old version — git reset --hard discards the changes in tracked files; the tree was clean before the update.\n' >&2
			by_hand "git reset --hard $old"
		fi
	fi
	exit 1
}

# --- The fetch ---------------------------------------------------------------------------------------
# The tag and, by tag following, the release tags in between, from origin. GIT_TERMINAL_PROMPT=0:
# a fetch that would ask for credentials fails instead of waiting. The tag is fetched even when it
# exists here: it can be moved on origin, and the update must stop with git's message when it did.
fetch_tag() {
	GIT_TERMINAL_PROMPT=0 git fetch --quiet origin tag "$1"
}

# --- The show ---------------------------------------------------------------------------------------

# The settings in the new .env.example that the current one does not have, by name.
new_settings() {
	local current_example="" new_example="" sed_prog='s/^([A-Z_]+)=.*/\1/p' added
	if [ -f .env.example ]; then current_example="$(cat .env.example)"; fi
	new_example="$(git show "$tag:.env.example" 2>/dev/null || true)"
	added="$(comm -13 \
		<(printf '%s\n' "$current_example" | sed -nE "$sed_prog" | sort) \
		<(printf '%s\n' "$new_example" | sed -nE "$sed_prog" | sort) | paste -sd ' ' -)"
	printf '%s' "$added"
}

# The releases between the installed version and the tag, oldest first: the tags reachable from
# the tag, newer than the installed version, sorted by version. Only --merged is asked of git —
# git older than 2.29 refuses --merged together with --no-merged — and version_cmp filters the
# list by hand. Their notes come from the annotated tags — text from the network: control
# characters other than newline and tab are removed, so an escape sequence cannot reach the
# terminal; the C1 controls too (U+0080 to U+009F, UTF-8 the bytes C2 80 to C2 9F — some terminals
# obey U+009B), as whole two-byte sequences, never as single bytes, which are UTF-8 continuations
# of accented letters and dashes: those stay. The removal repeats until nothing changes: in
# C2 C2 9B 9B one pass leaves C2 9B — itself a C1 control — behind.
show_releases() {
	local t raw contents title body
	# The pattern of the C1 sequences, as bytes: the shell's printf writes them (\302 is C2),
	# and awk removes every match of it, in the C locale, so the range is bytewise.
	local c1
	c1="$(printf '\302[\200-\237]')"
	while IFS= read -r t; do
		if [ -z "$t" ]; then continue; fi
		# Only the releases newer than the installed version, by hand for git older than 2.29.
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
	[ -n "$added" ] && printf '\nNew settings in .env.example: %s\n' "$added" || :
}

# --- The question -------------------------------------------------------------------------------

confirm() {
	local answer=""
	read -r -p "Update to $tag? A backup is saved first. [y/N] " answer || answer=""
	case "$answer" in [Yy] | [Yy][Ee][Ss]) return 0 ;; esac
	printf 'Cancelled; nothing was changed.\n'
	exit 0
}

# --- The backup -------------------------------------------------------------------------------------

saved_paths() { # $1 = the backup output: the paths it saved, joined with ", "
	printf '%s\n' "$1" | sed -nE 's/^Saved (.*)$/\1/p' |
		awk 'length($0) { printf "%s%s", (n++ ? ", " : ""), $0 } END { if (n) printf "\n" }'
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
# signals do not reach, in their own process group (set -m, a background job, wait, set +m), with
# stdin from /dev/null and the output to a log in the git dir, printed when it fails. A trapped
# signal makes wait return early: wait again until the job has ended.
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
		# The job ended, or a trapped signal cut the wait short: wait again while it is there.
		kill -0 "$pid" 2>/dev/null || break
	done
	# The pid is spent: a way back that starts later must not wait for it again.
	detached_pid=""
	if [ "$status" -ne 0 ]; then
		cat "$log" >&2 || :
	fi
	return "$status"
}

# --- The image of the running service -------------------------------------------------------------
# The build gives the name to the new image, and on the containerd image store the id of the old
# image is gone with it: `docker tag <id>` answers "No such image". The old image gets its second
# name before the merge — the name without its tag, plus :before-update — so the way back can put
# the name back and bring the service up without the registry. When the tag fails, the update goes
# on: the way back rebuilds instead. Best effort all around.
record_running_image() {
	local container
	container="$(docker compose ps -q rag-api 2>/dev/null)" || container=""
	[ -n "$container" ] || return 0
	old_image_id="$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null)" || old_image_id=""
	old_image_name="$(docker inspect -f '{{.Config.Image}}' "$container" 2>/dev/null)" || old_image_name=""
}

save_old_image() {
	[ -n "$old_image_id" ] && [ -n "$old_image_name" ] || return 0
	# The name without its tag: the tag is after the last colon, and a tag never holds a slash —
	# a colon before a slash is a registry port, which stays.
	local base="$old_image_name"
	case "${base##*:}" in */*) : ;; *) base="${base%:*}" ;; esac
	saved_image_name="$base:before-update"
	# Docker's error is hidden — /dev/null, not the log, or a later way back would print it —
	# and one line says what the operator needs to know: without the second name, going back
	# would rebuild the old image.
	if docker tag "$old_image_id" "$saved_image_name" >/dev/null 2>&1; then
		saved_image=true
	else
		printf 'update: the old image could not be kept; going back would rebuild it.\n' >&2
	fi
	return 0
}

# --- The way back -------------------------------------------------------------------------------

print_backup() { # the backup paths, for every message of the way back
	[ -n "$backup_list" ] && printf 'update: Backup: %s\n' "$backup_list" >&2 || :
}

# The commands to do it by hand, as the operator pastes them: every block starts with the cd to
# the repository and ends with the rm of the marker; the commands are joined with &&, one per
# line, indented and without the update: prefix. $1 = the git command between them, empty when
# there is none.
by_hand() { # $1 = the git command of the block, empty when there is none
	printf '  cd %q && \\\n' "$PWD" >&2
	if [ -n "$1" ]; then printf '  %s && \\\n' "$1" >&2; fi
	printf '  docker compose up -d --build --wait --wait-timeout 180 && \\\n' >&2
	printf '  rm %q\n' "$marker" >&2
}

# The signal caught during the merge: the merge has ended, so the way back starts now.
take_signal() {
	if [ -n "$signal_caught" ]; then rollback "the update was interrupted" "$signal_code"; fi
}

rollback() { # $1 = what failed, $2 = the exit code: goes back to the old version
	local what="$1" code="$2"
	# The way back runs to its end whatever any command and whatever the terminal does: signals
	# are ignored until it ends, a failed printf must not stop it, and it always ends in an exit.
	set +e
	trap '' INT TERM HUP PIPE QUIT
	printf 'update: %s\n' "$what" >&2
	printf 'update: Going back to the previous version. This may take a minute; wait for it to end.\n' >&2
	# Every git and docker command of the way back runs apart, like the merge.
	if ! run_detached "$update_log" git reset --keep "$old_sha"; then
		: # the check below says what happened
	fi
	# The code is back only when HEAD is the old commit and the tree is clean — tree_is. The
	# script never runs --hard: the tree was clean before the update, so the operator can.
	if ! tree_is "$old_sha"; then
		printf 'update: %s. The files are half updated; the way back did not finish.\nupdate: The tree was clean before the update. Do it by hand:\n' \
			"$what" >&2
		by_hand "git reset --hard $old_sha"
		print_backup
		exit "$code"
	fi
	# The service back on the old image, without the registry: the old image kept its second
	# name through the build. Whatever up_started is — the build may have moved the name
	# already — with a saved image the name goes back through it. The second name and the
	# marker go away only when that worked, or when the build put the name back itself; when
	# the tag fails and up had not begun, say so and keep both. Without the saved image, or
	# when the name could not be put back, straight to a build: the bad image is never brought
	# up again first.
	local name_back=false
	if [ "$saved_image" = true ]; then
		if run_detached "$update_log" docker tag "$saved_image_name" "$old_image_name"; then
			name_back=true
		fi
	fi
	if [ "$up_started" = true ]; then
		local up_ok=false
		if [ "$name_back" = true ] &&
			run_detached "$update_log" docker compose up -d --wait --wait-timeout 180; then
			up_ok=true
		fi
		if [ "$up_ok" != true ]; then
			if run_detached "$update_log" docker compose up -d --build --wait --wait-timeout 180; then
				up_ok=true
				# The build brought the old code up under the name: count the name as back,
				# so the marker goes away — the way back ended well.
				name_back=true
			fi
		fi
		if [ "$up_ok" != true ]; then
			printf 'update: %s. The code is back, but the service is not up. Do it by hand:\n' "$what" >&2
			by_hand ""
			print_backup
			exit "$code"
		fi
	elif [ "$saved_image" = true ] && [ "$name_back" != true ]; then
		printf 'update: %s. The code is back, but the old image could not be put back under its name. Do it by hand:\n' "$what" >&2
		by_hand ""
		print_backup
		exit "$code"
	elif [ "$saved_image" != true ] && [ "$build_started" = true ]; then
		# The build began and the up had not, and no image was kept: the failed build may have
		# left the name half-written. Rebuild the old code's image; if it fails, the state is
		# unknown — the marker stays, and the next run prints the way out.
		if ! run_detached "$update_log" docker compose build; then
			printf 'update: %s. The code is back, but the old image could not be rebuilt. The marker stays: %s\n' "$what" "$marker" >&2
			print_backup
			exit "$code"
		fi
	fi
	# The way back ended well — HEAD, clean tree, the service up when it had to be. The marker
	# goes away when there was no saved image or its name was put back; the old image no
	# longer needs its second name — a failed removal is no error.
	if [ "$saved_image" != true ] || [ "$name_back" = true ]; then
		rm -f "$marker"
	fi
	if [ "$saved_image" = true ]; then
		docker rmi "$saved_image_name" >/dev/null 2>&1 || :
	fi
	printf 'update: %s. The previous version is back.\n' "$what" >&2
	print_backup
	exit "$code"
}

# --- The main ------------------------------------------------------------------------------------

main() {
	parse_args "$@"

	# Before the merge, Ctrl+C just leaves: nothing was changed.
	trap 'exit 130' INT
	trap 'exit 143' TERM
	trap 'exit 129' HUP

	# The lock is the first thing after the arguments, before any version message: the marker of
	# a swap that did not end is checked before "Already up to date" could say otherwise.
	repo_git_dir
	acquire_lock
	check_marker

	# Without a terminal the question cannot be asked: --yes is required.
	if [ "$yes" != true ] && [ ! -t 0 ]; then
		fail "without a terminal, pass --yes to update"
	fi

	if [ -z "$tag" ]; then
		# The two reasons of a failure say it. The origin address is never printed: a token.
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
	local ordering spec merge_ok
	ordering="$(version_cmp "$tag" "$current")"
	if [ "$ordering" = 0 ]; then
		printf 'Already up to date: %s.\n' "$tag"
		exit 0
	fi
	if [ "$ordering" = "-1" ]; then
		fail "$tag is not newer than the installed version ($current)"
	fi

	# Tracked files changed: the merge would mix them with the update. Untracked files are fine.
	# A git status that fails is not a clean tree: the update stops instead of guessing.
	local tree_state
	tree_state="$(git status --porcelain --untracked-files=no)" ||
		fail "could not check the tree: git status failed"
	if [ -n "$tree_state" ]; then
		fail "there are uncommitted changes; commit or discard them first"
	fi

	# The tag must be local to be checked and merged: fetch it — even when it exists here, a tag
	# can be moved on origin. When git refuses because it changed, stop with its message.
	fetch_tag "$tag" || fail "could not fetch $tag from origin"
	git merge-base --is-ancestor HEAD "$tag" ||
		fail "HEAD is not an ancestor of $tag: it has commits of its own, or is on another branch"

	show_update

	if [ "$yes" != true ]; then
		confirm
	fi

	run_backup

	old_sha="$(git rev-parse HEAD)"
	record_running_image
	# The log of the commands that run apart, with umask 077: its content is the machine's.
	(umask 077; : >"$update_log")
	save_old_image
	# The marker of the swap, written just before the merge: the next run finds it if the machine
	# goes down or the update is killed from here to the end of `up`.
	write_marker || fail "could not record the update; nothing was changed"
	# The merge is the point of no return: while it runs apart, the traps only record the signal.
	signal_caught=""
	signal_code=0
	for spec in "INT:130" "TERM:143" "HUP:129" "QUIT:131" "PIPE:141"; do
		trap "signal_caught=${spec%%:*}; signal_code=${spec##*:}" "${spec%%:*}"
	done
	merge_ok=false
	if run_detached "$update_log" git merge --ff-only --no-overwrite-ignore "$tag"; then
		merge_ok=true
	fi
	# The merge has ended: from here on — foreground commands — a signal starts the way back.
	for spec in "INT:130" "TERM:143" "HUP:129" "QUIT:131" "PIPE:141"; do
		trap "rollback \"the update was interrupted\" ${spec##*:}" "${spec%%:*}"
	done
	take_signal
	if [ "$merge_ok" != true ]; then
		# A merge can fail half way: git writes the files, then cannot move the ref. Saying
		# "nothing was changed" then would be a lie.
		if tree_is "$old_sha"; then
			# Git refused the merge cleanly: nothing was touched, the swap never began. The
			# marker and the second name go away before "nothing was changed" is said, so the
			# next run does not report an unfinished update.
			rm -f "$marker"
			[ "$saved_image" = true ] && docker rmi "$saved_image_name" >/dev/null 2>&1 || :
			fail "the merge to $tag failed; nothing was changed"
		fi
		printf 'update: the merge to %s failed with the files half updated.\nupdate: The tree was clean before the update. Do it by hand:\n' \
			"$tag" >&2
		by_hand "git reset --hard $old_sha"
		print_backup
		exit 1
	fi

	# The build has begun: a way back from here, before the up, rebuilds the old code's image
	# when no image was kept — the failed build may have left the name half-written.
	build_started=true
	docker compose build || rollback "the build failed" 1

	up_started=true
	# The wait is bounded: a version that crashes at boot restarts for ever, the wait never ends.
	docker compose up -d --wait --wait-timeout 180 ||
		rollback "bringing the new version up failed" 1

	# The update succeeded: the signals are ignored until the end, the marker goes away, the old
	# image loses its second name — a failed removal is no error — and no failed message stops it.
	trap '' INT TERM HUP QUIT PIPE
	rm -f "$marker"
	[ "$saved_image" = true ] && docker rmi "$saved_image_name" >/dev/null 2>&1 || :
	printf 'Updated to %s.\n' "$tag" || :
	[ -n "$backup_list" ] && printf 'Backup: %s\n' "$backup_list" || :
}

main "$@"; exit $?