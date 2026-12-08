# Local helper for this machine, tracked on dani/main only (see .personal/README.md).
# Tool versions come from mise.toml, so they follow the repo's pins.
#
#   make setup      install Node, pnpm and Rust at the pinned versions, then pnpm install
#   make dogfood    build and install the grey-icon dogfood app from the current branch
#   make check      fmt, clippy and tests for one crate:  make check CRATE=ide-ssh
#   make doctor     show which tool versions make will use
#   make link       show the dani/main files in a worktree:  make link TO=<worktree>
#   make hooks      link every new worktree automatically (again after pnpm install)
#   make sync       sync the fork's main from upstream, rebase dani/main on it, push dani/main

# The dani/main checkout this Makefile lives in (also when it is a symlink in another worktree).
PERSONAL := $(patsubst %/,%,$(dir $(realpath $(firstword $(MAKEFILE_LIST)))))
TO ?= .

NODE_VERSION := $(shell sed -n 's/^node = "\(.*\)"/\1/p' mise.toml)
PNPM_VERSION := $(shell sed -n 's/^"npm:pnpm" = "\(.*\)"/\1/p' mise.toml)
RUST_VERSION := $(shell sed -n 's/^rust = { version = "\([^"]*\)".*/\1/p' mise.toml)
CRATE ?= ide-ssh

FNM_DIR ?= $(HOME)/.local/share/fnm
NODE_BIN := $(FNM_DIR)/node-versions/v$(NODE_VERSION)/installation/bin
CARGO_BIN := $(HOME)/.cargo/bin

# Scripts that recipes start (pnpm dogfood:local runs cargo, node) see the pinned tools first.
export PATH := $(NODE_BIN):$(CARGO_BIN):$(PATH)

# macOS make 3.81 runs simple commands with its own PATH, so recipes call tools by full path.
NODE := $(NODE_BIN)/node
NPM := $(NODE_BIN)/npm
PNPM := $(NODE_BIN)/pnpm
CARGO := $(CARGO_BIN)/cargo
RUSTUP := $(CARGO_BIN)/rustup

.PHONY: help setup node pnpm rust deps dogfood dogfood-build check doctor link hooks sync

help:
	@sed -n 's/^#   //p' $(MAKEFILE_LIST)

setup: node pnpm rust deps

node:
	@command -v fnm >/dev/null || { echo "fnm missing: brew install fnm"; exit 1; }
	@test -x "$(NODE)" || fnm install $(NODE_VERSION)

pnpm: node
	@[ "$$($(PNPM) --version 2>/dev/null)" = "$(PNPM_VERSION)" ] || $(NPM) install -g pnpm@$(PNPM_VERSION)

rust:
	@if test -x "$(RUSTUP)"; then \
		$(RUSTUP) toolchain install $(RUST_VERSION) --profile minimal -c rustfmt -c clippy; \
	else \
		curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y \
			--default-toolchain $(RUST_VERSION) --profile minimal -c rustfmt -c clippy; \
	fi

deps: pnpm
	$(PNPM) install

dogfood: doctor
	$(PNPM) dogfood:local
	@# The install copied the app to /Applications; drop the build copy so Spotlight lists it once.
	@target=$$($(CARGO) metadata --format-version 1 --no-deps | sed -n 's/.*"target_directory":"\([^"]*\)".*/\1/p'); \
	  if [ "$$(uname)" = Darwin ] && [ -n "$$target" ]; then rm -rf "$$target/release/bundle/macos/openidea_dogfood.app"; fi

dogfood-build: doctor
	$(PNPM) dogfood:local --build-only

check:
	$(CARGO) fmt --all --check
	$(CARGO) clippy -p $(CRATE) --all-targets -- -D warnings
	$(CARGO) test -p $(CRATE)

doctor:
	@echo "node   $$($(NODE) --version 2>/dev/null || echo missing)   (pinned v$(NODE_VERSION))"
	@echo "pnpm   $$($(PNPM) --version 2>/dev/null || echo missing)   (pinned $(PNPM_VERSION))"
	@echo "cargo  $$($(CARGO) --version 2>/dev/null | cut -d' ' -f2)   (pinned $(RUST_VERSION))"
	@echo "branch $$(git branch --show-current)"

link:
	@"$(PERSONAL)/.personal/link.sh" "$(TO)"

hooks:
	@"$(PERSONAL)/.personal/install-hook.sh"

sync:
	@test -z "$$(git -C "$(PERSONAL)" status --porcelain)" || { echo "dani/main has uncommitted changes in $(PERSONAL)"; exit 1; }
	gh repo sync danipl/openidea --branch main
	git -C "$(PERSONAL)" fetch origin
	git -C "$(PERSONAL)" rebase origin/main
	git -C "$(PERSONAL)" push --force-with-lease origin dani/main
