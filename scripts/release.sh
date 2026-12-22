#!/usr/bin/env bash
# Publishes a version: checks, version bump, tag and GitHub release. Used through the Makefile.
#
#   scripts/release.sh notes      prints the notes made from the commits since the last release
#   scripts/release.sh publish    VERSION=x.y.z, and optionally TITLE, NOTES (a file) and YES=1
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "release: $*" >&2; exit 1; }
package_version() { node -p 'JSON.parse(fs.readFileSync("package.json", "utf8")).version'; }
last_tag() { git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true; }

section() { # title, then lines on stdin; prints nothing when there are none
	local lines
	lines="$(cat)"
	[ -z "$lines" ] || printf '## %s\n\n%s\n\n' "$1" "$lines"
}

# Subjects of the given commit types, as a list, without the "type(scope): " prefix. Breaking changes
# ("feat!:") have their own section.
subjects() { printf '%s\n' "$commits" | sed -nE "s/^($1)(\([^)]*\))?: (.+)$/- \3/p"; }

settings() { git show "$1:.env.example" 2>/dev/null | sed -nE 's/^([A-Z_]+)=.*/\1/p' | sort; }

upgrading() {
	if [ -z "$previous" ]; then echo "- First release: see the README to get started."; return; fi
	local added removed
	added="$(comm -13 <(settings "$previous") <(settings HEAD) | paste -sd ' ' -)"
	removed="$(comm -23 <(settings "$previous") <(settings HEAD) | paste -sd ' ' -)"
	[ -z "$added" ] || echo "- New settings in \`.env\`: $added. See \`.env.example\`."
	[ -z "$removed" ] || echo "- Settings no longer used: $removed."
	if ! git diff --quiet "$previous" HEAD -- src/services/chunker.ts src/utils/clean-text.ts src/extractors; then
		echo "- The preparation of the text changed. Indexed documents keep working; send them again to benefit."
	fi
	[ -n "$added$removed" ] || echo "- No changes to the settings."
}

generate_notes() {
	previous="$(last_tag)"
	commits="$(git log --no-merges --format=%s ${previous:+"$previous..HEAD"})"
	printf '%s\n' "$commits" | sed -nE 's/^[a-z]+(\([^)]*\))?!: (.+)$/- \2/p' | section "Breaking changes"
	subjects 'feat' | section "Added"
	subjects 'fix' | section "Fixed"
	subjects 'perf|refactor|docs|chore|build|ci|test|style' | grep -vE '^- release v[0-9]' | section "Other changes" || true
	printf '%s\n' "$commits" | grep -vE '^[a-z]+(\([^)]*\))?!?: ' | sed 's/^/- /' | section "Uncategorized" || true
	upgrading | section "Upgrading"
}

publish() {
	local version="${VERSION:-}" title="${TITLE:-}" notes_file="${NOTES:-}" tag current previous_tag answer
	version="${version#v}"
	[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
		fail "usage: make release VERSION=x.y.z [TITLE=\"...\"] [NOTES=file.md] [YES=1]"
	tag="v$version"
	title="${title:-$tag}"
	[ -z "$notes_file" ] || [ -s "$notes_file" ] || fail "the notes file $notes_file is missing or empty"

	command -v gh >/dev/null || fail "the GitHub CLI is required: https://cli.github.com"
	gh auth status >/dev/null 2>&1 || fail "run: gh auth login"
	[ "$(git branch --show-current)" = main ] || fail "switch to main first"
	[ -z "$(git status --porcelain)" ] || fail "there are uncommitted changes"
	git fetch --quiet --tags origin main
	[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "main differs from origin/main; pull or push first"

	workdir="$(mktemp -d)"
	trap 'rm -rf "$workdir"' EXIT

	if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
		# An earlier run may have stopped after the push. Then only the last step is missing.
		[ "$(git rev-parse "$tag^{commit}")" = "$(git rev-parse HEAD)" ] || fail "$tag already exists"
		! gh release view "$tag" >/dev/null 2>&1 || fail "$tag is already published"
		git tag -l --format='%(contents:body)' "$tag" >"$workdir/notes.md"
		[ -z "$notes_file" ] || cp "$notes_file" "$workdir/notes.md"
		echo "$tag was already pushed. Creating the GitHub release."
		create_github_release "$tag" "$title"
		return
	fi

	current="$(package_version)"
	previous_tag="$(last_tag)"
	# The first release may use the version that is already in package.json.
	if [ -n "$previous_tag" ] || [ "$version" != "$current" ]; then
		[ "$version" != "$current" ] && [ "$(printf '%s\n%s\n' "$current" "$version" | sort -V | tail -n 1)" = "$version" ] ||
			fail "$version is not newer than $current"
	fi

	if [ -n "$notes_file" ]; then cp "$notes_file" "$workdir/notes.md"; else generate_notes >"$workdir/notes.md"; fi

	echo "Running the checks..."
	if ! make -j3 check test-integration build >"$workdir/checks.log" 2>&1; then
		tail -n 60 "$workdir/checks.log" >&2
		fail "the checks failed; nothing was changed"
	fi

	printf '\n%s\n%s\n\n' "$title" "$(printf '%*s' "${#title}" '' | tr ' ' '=')"
	cat "$workdir/notes.md"
	if [ "${YES:-}" != 1 ]; then
		read -r -p "Publish $tag to $(git remote get-url origin)? [y/N] " answer
		[ "$answer" = y ] || fail "cancelled; nothing was changed"
	fi

	local before
	before="$(git rev-parse HEAD)"
	if [ "$version" != "$current" ]; then
		VERSION="$version" node -e '
			const text = fs.readFileSync("package.json", "utf8");
			fs.writeFileSync("package.json", text.replace(/("version": ")[^"]+/, `$1${process.env.VERSION}`));'
		git commit --quiet -m "chore: release $tag" package.json
	fi
	# `verbatim` keeps the Markdown headings, which git would take for comments.
	{ printf '%s\n\n' "$title"; cat "$workdir/notes.md"; } | git tag -a "$tag" --cleanup=verbatim -F -

	# Atomic: the commit and the tag arrive together or not at all.
	if ! git push --quiet --atomic origin main "$tag"; then
		git tag -d "$tag" >/dev/null
		git reset --quiet --keep "$before"
		fail "the push was refused; the local commit and tag were undone"
	fi
	create_github_release "$tag" "$title"
}

create_github_release() {
	gh release create "$1" --verify-tag --title "$2" --notes-file "$workdir/notes.md" ||
		fail "$1 was pushed, but the GitHub release failed. Run the same command again to finish."
}

case "${1:-}" in
	notes) generate_notes ;;
	publish) publish ;;
	*) fail "usage: $0 notes | publish" ;;
esac
