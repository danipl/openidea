#!/bin/sh
# Shows the personal files of dani/main in another worktree of this repository:
#   .personal/link.sh [<worktree>]   (default: the current directory's worktree)
# Each path in .personal/overlay becomes a symlink to this checkout, and the worktree gets its
# own ignore file (core.excludesFile, per worktree) listing them, so they are never committed
# to a feature branch. dani/main itself is untouched. Safe to run again.
set -eu

personal=$(cd "$(dirname "$0")/.." && pwd -P)
target=$(cd "${1:-.}" && git rev-parse --show-toplevel)
target=$(cd "$target" && pwd -P)
if [ "$target" = "$personal" ]; then
  echo "link.sh: $target is dani/main itself; nothing to do"
  exit 0
fi

common=$(git -C "$target" rev-parse --path-format=absolute --git-common-dir)
if [ "$common" != "$(git -C "$personal" rev-parse --path-format=absolute --git-common-dir)" ]; then
  echo "link.sh: $target is not a worktree of this repository" >&2
  exit 1
fi

paths=$(sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$personal/.personal/overlay")

# The worktree's ignore file: the user's global ignores plus the overlay paths.
ignore="$common/info/personal-overlay-ignore"
global=$(git config --global --get core.excludesFile 2>/dev/null || true)
[ -n "$global" ] || global="${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore"
{
  if [ -f "$global" ]; then cat "$global"; fi
  echo "# dani/main overlay (.personal/link.sh)"
  echo "/.personal"
  for p in $paths; do echo "/$p"; done
} > "$ignore"
git -C "$target" config extensions.worktreeConfig true
git -C "$target" config --worktree core.excludesFile "$ignore"

linked=0
for p in $paths; do
  dest="$target/$p"
  if [ -L "$dest" ] || [ ! -e "$dest" ]; then
    mkdir -p "$(dirname "$dest")"
    ln -sfn "$personal/$p" "$dest"
    linked=$((linked + 1))
  elif [ -n "$(git -C "$target" ls-files -- "$p")" ]; then
    echo "link.sh: skipped $p: tracked on this branch (did upstream add it?)" >&2
  else
    echo "link.sh: skipped $p: a real file is there; move it to $personal/$p, then run again" >&2
  fi
done
echo "linked $linked paths into $target"
