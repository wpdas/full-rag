# The update functions shared by scripts/update.sh and the launcher (scripts/fullrag): finding
# the latest release, comparing versions, and the once-a-day check with its cache in the git dir.
# Sourced, never run: update.sh sources it at its start — before the merge of an update replaces
# the files — and the launcher sources it before it starts the session or reads the cache.
#
# bash 3.2 (macOS) and Linux; the POSIX tools only. No jq, no new dependency.

# The value of a variable: environment first, then .env, then the default. The reading snapshot.sh
# does: .env is read with sed, never sourced.
setting() {
	local value="${!1:-}"
	if [ -z "$value" ] && [ -f .env ]; then value="$(sed -n "s/^$1=//p" .env | tail -n 1)"; fi
	printf '%s' "${value:-${2:-}}"
}

# UPDATE_CHECK=false in .env — or in the environment — turns the background check off. The service
# never reads it: only the command does, so config.ts does not read it either.
update_check_enabled() {
	[ "$(setting UPDATE_CHECK true)" != false ]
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
	redirect="$(curl --silent --head --max-time 5 --output /dev/null --write-out '%{redirect_url}' "$url")" || return 1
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
# cache and never ask; the session checks once, in the background, at its start.

update_cache_file() { # the path of the cache; fails when there is no git dir
	git rev-parse --git-path fullrag-update 2>/dev/null
}

update_cache_write() { # $1 = the time of the attempt, $2 = the tag found: written atomically
	local file tmp
	file="$(update_cache_file)" || return 1
	tmp="$file.tmp.$$"
	{
		printf '%s\n' "$1"
		printf '%s\n' "$2"
	} >"$tmp" && mv -f "$tmp" "$file"
}

cached_update_tag() { # the tag of the last check; empty when there is none or no cache
	local file tag=""
	file="$(update_cache_file)" || return 0
	[ -f "$file" ] || return 0
	tag="$(sed -n '2p' "$file" 2>/dev/null || true)"
	printf '%s' "$tag"
}

check_for_update() { # the check itself: never fails, never waits longer than curl's --max-time
	update_check_enabled || return 0
	local file now last tag=""
	file="$(update_cache_file)" || return 0
	now="$(date +%s)"
	last="$(sed -n '1p' "$file" 2>/dev/null || true)"
	case "$last" in "" | *[!0-9]*) last=0 ;; esac
	if [ "$((now - last))" -lt 86400 ]; then return 0; fi
	# The attempt: the redirect request of latest_release_tag. The time is written whatever the
	# result, so a failed check also waits a day.
	tag="$(latest_release_tag 2>/dev/null || true)"
	update_cache_write "$now" "$tag" || true
	return 0
}