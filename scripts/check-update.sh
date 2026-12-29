# The update functions shared by scripts/update.sh and the launcher (scripts/fullrag): finding
# the latest release, comparing versions, and the once-a-day check with its cache in the git dir.
# Sourced, never run: update.sh sources it at its start — before the merge of an update replaces
# the files — and the launcher sources it before it starts the session or reads the cache.
#
# bash 3.2 (macOS) and Linux; the POSIX tools only. No jq, no new dependency.

# The value of a variable: environment first, then .env, then the default. The reading snapshot.sh
# does: .env is read with sed, never sourced. Spaces around the = are allowed, and an `export`
# prefix before the name, as Compose allows when it reads .env. LC_ALL=C reads the file byte by
# byte: a byte that is not UTF-8 does not stop the tools.
# Every tool here is guarded: the round of a session reads this with a PATH of its own, and the
# terminal must never see an error of the update machinery.
setting() {
	local value="${!1:-}"
	if [ -z "$value" ] && [ -f .env ]; then
		value="$(
			LC_ALL=C sed 's/^[[:space:]]*export[[:space:]][[:space:]]*//' .env 2>/dev/null |
				LC_ALL=C sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" 2>/dev/null |
				tail -n 1 2>/dev/null
		)"
	fi
	printf '%s' "${value:-${2:-}}"
}

# UPDATE_CHECK in .env — or in the environment — turns the background check off: false, 0, no and
# off, in any case. The value is read as Compose reads it: quotes, spaces around it, a trailing
# comment and CR are accepted. The service never reads it: only the command does, so config.ts
# does not read it either.
update_check_enabled() {
	local value quote
	value="$(setting UPDATE_CHECK true)"
	# The value is read as Compose reads it: CR and spaces around it removed, a quoted value
	# loses its quotes, an unquoted one loses a trailing comment. LC_ALL=C reads the bytes: a
	# byte that is not UTF-8 does not stop the tools. A tool missing degrades to the default —
	# on — and prints nothing.
	value="$(
		printf '%s' "$value" |
			LC_ALL=C tr -d '\r' 2>/dev/null |
			LC_ALL=C sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' 2>/dev/null
	)"
	case "$value" in
		'"'*)
			# A quoted value keeps only what is between the opening quote and the next one
			# of the same kind: a comment after the closing quote is not part of it —
			# `UPDATE_CHECK="false" # no checks` is off, as Compose reads it.
			quote='"'
			value="${value#?}"
			value="${value%%$quote*}"
			;;
		"'"*)
			quote="'"
			value="${value#?}"
			value="${value%%$quote*}"
			;;
		*)
			# Not quoted: a trailing comment is not part of the value.
			value="$(printf '%s' "$value" | LC_ALL=C sed -e 's/[[:space:]]*#.*$//' 2>/dev/null)"
			;;
	esac
	value="$(
		printf '%s' "$value" |
			LC_ALL=C sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' 2>/dev/null
	)"
	case "$(printf '%s' "$value" | LC_ALL=C tr '[:upper:]' '[:lower:]' 2>/dev/null)" in
		false | 0 | no | off) return 1 ;;
	esac
	return 0
}

# --- The latest release ------------------------------------------------------------------------------
# The tag of the latest published release, from the redirect of the releases page: GitHub answers
# /releases/latest with a redirect to /releases/tag/<tag> only when a release is published. No API,
# no token, and nothing about the installation leaves the machine. The repository comes from the
# origin remote, in the https and ssh forms; not GitHub, no check. FULLRAG_RELEASES_URL overrides
# the address, for the tests.
#
# It fails with the reason of the failure in its exit code, and never prints the origin address,
# which may hold a token: 2 when the origin is not a GitHub repository, 1 when GitHub could not be
# reached — the check could not get a published release from it either way.
latest_release_tag() {
	local url="${FULLRAG_RELEASES_URL:-}"
	if [ -z "$url" ]; then
		local remote owner_repo owner repository
		remote="$(git remote get-url origin 2>/dev/null)" || return 2
		# The https and the ssh forms of a GitHub address.
		case "$remote" in
			https://github.com/*) owner_repo="${remote#https://github.com/}" ;;
			ssh://git@github.com/*) owner_repo="${remote#ssh://git@github.com/}" ;;
			git@github.com:*) owner_repo="${remote#git@github.com:}" ;;
			*) return 2 ;;
		esac
		owner_repo="${owner_repo%.git}"
		owner="${owner_repo%%/*}"
		repository="${owner_repo#*/}"
		# One owner and one repository, and nothing else in the address.
		if [ "$repository" = "$owner_repo" ]; then return 2; fi
		case "$repository" in
			*/*) return 2 ;;
		esac
		if [ -z "$owner" ] || [ -z "$repository" ]; then return 2; fi
		url="https://github.com/$owner/$repository/releases/latest"
	fi
	local redirect release
	# --disable first: a ~/.curlrc could break the check or send credentials with it.
	redirect="$(curl --disable --silent --head --max-time 5 --output /dev/null --write-out '%{redirect_url}' "$url")" || return 1
	# No redirect: no published release, or the check could not reach the address.
	if [ -z "$redirect" ]; then return 1; fi
	release="${redirect##*/releases/tag/}"
	# The redirect is not to a release tag: not published, or a malformed address.
	if [ "$release" = "$redirect" ]; then return 1; fi
	[[ "$release" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
	printf '%s' "$release"
}

# --- The versions -----------------------------------------------------------------------------------

package_version() { # echoes the version in package.json; fails (returns 1) when it cannot be read
	local version
	version="$(awk -F'"' '/^[[:space:]]*"version":[[:space:]]*"/ { print $4; exit }' package.json)" ||
		return 1
	if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
		printf '%s' "$version"
		return 0
	fi
	return 1
}

version_cmp() { # $1 and $2, x.y.z with an optional v: echoes 1, 0 or -1, the first against the second
	local a="${1#v}" b="${2#v}"
	local a1 a2 a3 b1 b2 b3
	a1="${a%%.*}"; a="${a#*.}"; a2="${a%%.*}"; a3="${a#*.}"
	b1="${b%%.*}"; b="${b#*.}"; b2="${b%%.*}"; b3="${b#*.}"
	# 10# forces decimal: a field like 08 is not octal.
	a1=$((10#$a1)) a2=$((10#$a2)) a3=$((10#$a3))
	b1=$((10#$b1)) b2=$((10#$b2)) b3=$((10#$b3))
	if [ "$a1" -gt "$b1" ]; then echo 1; return; fi
	if [ "$a1" -lt "$b1" ]; then echo -1; return; fi
	if [ "$a2" -gt "$b2" ]; then echo 1; return; fi
	if [ "$a2" -lt "$b2" ]; then echo -1; return; fi
	if [ "$a3" -gt "$b3" ]; then echo 1; return; fi
	if [ "$a3" -lt "$b3" ]; then echo -1; return; fi
	echo 0
}

# --- The cache ---------------------------------------------------------------------------------------
# The last check in the git dir (`git rev-parse --git-path fullrag-update`): the time of the last
# attempt and the tag it found, empty when there is none, written atomically. At most one attempt
# a day, also when it failed; UPDATE_CHECK=false turns the check off. The menu rounds read the
# cache and never ask; the session checks once, in the background, at its start. A failed check
# keeps the tag the cache knew and renews only the time: offline, the menu still shows the update
# it knows, and shows none when there is none known.

update_cache_file() { # the path of the cache; fails when there is no git dir
	git rev-parse --git-path fullrag-update 2>/dev/null
}

update_cache_write() { # $1 = the time of the attempt, $2 = the tag found: written atomically
	local file tmp
	file="$(update_cache_file)" || return 1
	tmp="$file.tmp.$$"
	if {
		printf '%s\n' "$1"
		printf '%s\n' "$2"
	} >"$tmp" && mv -f "$tmp" "$file"; then
		return 0
	fi
	# The write failed: nothing of the attempt is left behind.
	rm -f "$tmp"
	return 1
}

cached_update_tag() { # the tag of the last check; empty when there is none or no cache
	local file tag=""
	file="$(update_cache_file)" || return 0
	[ -f "$file" ] || return 0
	tag="$(sed -n '2p' "$file" 2>/dev/null || true)"
	printf '%s' "$tag"
}

# The time of the last recorded attempt, in the cache file $1: 0 when there is none, when it
# cannot be read, or when it is in the future of $2 (the caller's now) — a clock that went back,
# or a hand-edited cache: a future time counts as never, so the check runs. 10# forces decimal:
# a cached time like 0899 is not octal.
last_attempt_seconds() { # $1 = the cache file, $2 = now
	local last
	last="$(sed -n '1p' "$1" 2>/dev/null || true)"
	case "$last" in
		"" | *[!0-9]*) last=0 ;;
		*) last=$((10#$last)) ;;
	esac
	if [ "$last" -gt "$2" ]; then last=0; fi
	printf '%s' "$last"
}

# The age of the check lock, in seconds: 0 when it cannot be read. The modification time is asked
# of three tools, in order, and the first that answers with a number wins — as the update's lock
# does (a different lock, in a different file: the two never mix). A time in the future of now
# gives a negative age: the caller takes such a lock over, as it takes an old one.
lock_age_seconds() { # $1 = the lock dir
	local t now
	now="$(date +%s)"
	for t in "$(date -r "$1" +%s 2>/dev/null || true)" \
		"$(stat -f %m "$1" 2>/dev/null || true)" \
		"$(stat -c %Y "$1" 2>/dev/null || true)"; do
		case "$t" in
			"" | *[!0-9]*) ;;
			*)
				printf '%s' "$((now - t))"
				return 0
				;;
		esac
	done
	printf '%s' 0
}

check_for_update() { # the check itself: never fails, never waits longer than curl's --max-time
	update_check_enabled || return 0
	local file now last old_tag tag lock age stale
	file="$(update_cache_file)" || return 0
	now="$(date +%s)"
	last="$(last_attempt_seconds "$file" "$now")"
	if [ "$((now - last))" -lt 86400 ]; then return 0; fi
	# One check at a time, even with several sessions open at once: an mkdir lock beside the
	# cache, taken over when it is older than a minute. Without the lock, no request.
	lock="${file}-check.lock"
	if ! mkdir "$lock" 2>/dev/null; then
		age="$(lock_age_seconds "$lock")"
		# A young lock is another check, running or about to run: no request. A lock dated in
		# the future — a clock that went back, or a hand-made lock — counts as stale.
		if [ "$age" -ge 0 ] && [ "$age" -le 60 ]; then return 0; fi
		# Stale: taken over, by an atomic mv to a unique name, as the update's lock does —
		# only one process can win it, and the loser makes no request.
		stale="$lock.takeover.$$"
		mv "$lock" "$stale" 2>/dev/null || return 0
		rm -rf "$stale"
		mkdir "$lock" 2>/dev/null || return 0
	fi
	# The lock is held: the time is read again — another check may have finished since the
	# first read and recorded its attempt, and then this one must not ask twice. The clock is
	# read again too: against the old time, that attempt would look like the future.
	now="$(date +%s)"
	last="$(last_attempt_seconds "$file" "$now")"
	if [ "$((now - last))" -lt 86400 ]; then
		rmdir "$lock" 2>/dev/null || true
		return 0
	fi
	# The attempt is recorded BEFORE the request: the time of this attempt and the tag of the
	# last one, so a failed check keeps the update it knows and renews only the time — and if
	# the cache cannot be written, no request is made at all.
	old_tag="$(cached_update_tag 2>/dev/null || true)"
	if ! update_cache_write "$now" "$old_tag"; then
		rmdir "$lock" 2>/dev/null || true
		return 0
	fi
	tag="$(latest_release_tag 2>/dev/null || true)"
	# A tag found replaces the old one; a failed check keeps it, as above.
	if [ -n "$tag" ]; then update_cache_write "$now" "$tag" || true; fi
	rmdir "$lock" 2>/dev/null || true
	return 0
}