#!/bin/sh
# Installs a git post-checkout hook that runs .personal/link.sh in every new worktree.
# `pnpm install` (simple-git-hooks) may remove it again; run this (make hooks) once more then.
set -eu

personal=$(cd "$(dirname "$0")/.." && pwd -P)
hook="$(git -C "$personal" rev-parse --path-format=absolute --git-common-dir)/hooks/post-checkout"
cat > "$hook" <<EOF
#!/bin/sh
# dani/main overlay: link the personal files into a new worktree (see $personal/.personal/README.md).
# A new worktree's first checkout comes from the null commit.
[ "\$1" = 0000000000000000000000000000000000000000 ] || exit 0
"$personal/.personal/link.sh" . >/dev/null 2>&1 || true
EOF
chmod +x "$hook"
echo "installed $hook"
