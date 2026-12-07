# dani/main — personal overlay of danipl/openidea

`main` mirrors upstream `l0ng-ai/openidea`. `dani/main` is `main` plus files that are only for this
machine and this workflow: the `Makefile` (setup, dogfood builds), `.agents/sdlc.yaml` (gsdlc skills),
`.agents/plans/` (ticket plans) and `openspec/`. It is never part of a PR. Features not yet in upstream
are merged into it to use them locally (`make dogfood`); the "Fork workflow" section at the top of
`AGENTS.md` (on this branch only) tells agents the rules.

## Layout

- `~/workspace/community/openidea` — main checkout, any branch.
- `~/workspace/community/openidea-personal` — worktree, always on `dani/main`. Edit and commit the
  personal files here.
- Feature worktrees — branches start from `origin/main`. `make link` puts symlinks to the paths in
  `.personal/overlay` into them, ignored by that worktree only (its own `core.excludesFile`), so
  `make dogfood`, the gsdlc skills and `openspec` work there while the branch stays clean.

## Daily use

```bash
# once: link every new worktree automatically (re-run after `pnpm install` resets git hooks)
make -C ~/workspace/community/openidea-personal hooks

# a worktree made before the hook, or the main checkout
make -C ~/workspace/community/openidea-personal link TO=~/workspace/community/openidea

# plans and openspec changes written from any worktree land here: commit them on dani/main
git -C ~/workspace/community/openidea-personal add -A
git -C ~/workspace/community/openidea-personal commit -m "plans: …"

# keep dani/main on top of upstream main, and back it up on the fork
make -C ~/workspace/community/openidea-personal sync
```

Delivery to upstream is unchanged: feature branch from `origin/main`, push it, open the PR against
`l0ng-ai/openidea:main`.
