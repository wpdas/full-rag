#!/usr/bin/env bash
# Links the `fullrag` command into a folder of the PATH, so it runs from any folder. Used through
# the Makefile.
#
#   scripts/install-cli.sh install     link it into BIN_DIR (default ~/.local/bin)
#   scripts/install-cli.sh uninstall   remove the link
#
# It never replaces a file or a link that does not point to scripts/fullrag, and it never edits the
# shell profile: when the folder is not in PATH it only prints the line to add. Both are safe to
# repeat.
set -euo pipefail
cd "$(dirname "$0")/.."

# The real, absolute path of the launcher, so the link and the check below agree on re-runs.
source="$(cd -P "$(dirname "$0")" && pwd)/fullrag"
bin_dir="${BIN_DIR:-$HOME/.local/bin}"
target="$bin_dir/fullrag"

points_to_source() { # is $target a link to the launcher?
	[ -L "$target" ] || return 1
	[ "$(readlink "$target")" = "$source" ]
}

install() {
	mkdir -p "$bin_dir"
	if [ -e "$target" ] || [ -L "$target" ]; then
		# Something is already there: replace it only if it is our own link.
		if points_to_source; then
			echo "Already installed: $target"
		else
			echo "Refusing to replace $target: it is not a link to $source." >&2
			echo "Remove it and run make install-cli again." >&2
			exit 1
		fi
	else
		ln -s "$source" "$target"
		echo "Installed $target"
	fi
	# If the folder is not in PATH, print the line to add; never edit the profile.
	case ":$PATH:" in
		*":$bin_dir:"*) ;;
		*) echo "Add this to your PATH: export PATH=\"$bin_dir:\$PATH\"" ;;
	esac
}

uninstall() {
	if points_to_source; then
		rm "$target"
		echo "Removed $target"
	elif [ -e "$target" ] || [ -L "$target" ]; then
		echo "Refusing to remove $target: it is not a link to $source." >&2
		exit 1
	else
		echo "Nothing to remove: $target does not exist."
	fi
}

case "${1:-}" in
	install) install ;;
	uninstall) uninstall ;;
	*)
		echo "Usage: $0 install | uninstall" >&2
		exit 1
		;;
esac