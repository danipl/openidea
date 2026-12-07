# 8677 — Remote projects: show the cached project tree while the connection starts

- Ticket: https://github.com/l0ng-ai/openidea/issues/8677
- Branch: `feat/8677-remote-cached-project-tree` (base `origin/main` @ 32fa8b60f)
- Mode: plan file (no OpenSpec root in this repository; `.agents/plans/` is in `.git/info/exclude`, so this file stays local)

---

## 1. Proposal

### Why

Reopening a remote project shows an empty window until `openidea-server` answers. On a slow link or a
large project this takes several seconds every time. The desktop only remembers which folders were
expanded (`openidea.projectTree.expanded:<root>`, `src/features/project-tree/store.ts:212`), not what
they contained. The server index warm-starts (`crates/ide-index/src/store.rs`), but it lives on the
remote machine.

### In scope

- Desktop-side cache of the project tree of remote windows: listings of loaded folders + expanded set,
  capped at 3000 folders (`MAX_PERSISTED`), versioned, no file contents or outlines.
- Stored as one JSON file per remote location under the local data folder, read/written/deleted by
  `#[desktop_command]`s on `spawn_blocking`.
- A read-only **preview** of the Project view while the connection starts, with a
  "Cached from {time} · Connecting…" line; mutating actions disabled.
- Reconcile in place when the session is ready; rewrite the cache (debounced on fs changes, on close).
- Removal by Invalidate Caches, Remove from Recent Projects, deleting the SSH configuration.
- New strings in `en.json` and `zh.json`.

### Out of scope

Local projects; file contents, tabs, outlines, VCS colours; Go to File cache; faster connect; a setting
to turn the cache off; dev containers / WSL targets (follow-up if the preview proves useful).

### Drift reconciliation

| Ticket assumption | Current code |
| :--- | :--- |
| The Project view can draw before the session exists | **No.** `Workbench.tsx:146-164` mounts the workbench only when `useProject.project` is set, which happens at the end of `attachRemote` (`platform/remote.ts:309`). Until then a full-window `ProjectOpening` overlay covers an inert Welcome page. |
| The tree store can be seeded on init | `initProjectTree` (`store.ts:498`) runs from `project-tree/index.ts:69` only when `useProject.project.root` changes, and always clears `listings`. |
| Commands are safe to call before the session | **No.** Before `enableRemote` (`remote.ts:163`) the invoke route is local: a `listDir` on a remote path would read the desktop's disk. The preview must make **no** IPC for tree data. |
| The cache key is "host + remote root" | Before connecting, only the requested location is known (`remoteLocation(target, path)`, the key the Recent list uses). The resolved root (`r.root`) is known after connect; it is stored inside the cache file. |
| "Clear caches" | Is File › Invalidate Caches (`ide-workspace/src/caches.rs`): it always removes `<local_data_dir>/index`. Storing the cache under `index/remote-tree/` gets this for free. |

The first drift makes the work larger than the ticket's prompt assumed: a preview surface has to exist
before the workbench mounts. See Decisions D1 and Open Questions.

### Capabilities affected

`project-tree` (store, view, actions), `remote-dev` (opening flow), `workbench` (opening overlay),
`src-tauri` commands (new `remote_tree_cache` domain), `welcome` (Remove from Recent), `settings` (SSH
configuration delete).

---

## 2. Spec delta — `project-tree` / remote cached preview

### ADDED Requirements

#### Requirement: Remote tree cache storage
The desktop app SHALL store, per remote location, a versioned cache of the Project view's loaded
folder listings and expanded folders, capped at 3000 folders, containing file names and kinds only.

##### Scenario: Round trip
- WHEN the cache for location `ssh://dev/home/u/app` is written and read back
- THEN the read returns the same resolved root, listings and expanded set

##### Scenario: Corrupt or old format
- WHEN the cache file cannot be parsed or has another format version
- THEN the read returns none and the tree loads live as today

##### Scenario: Size cap
- WHEN more than 3000 folders are written
- THEN only the first 3000 (expanded and nearest the root first) are stored

#### Requirement: Cached preview while connecting
When a remote project is opening and a cache exists for its location, the window SHALL show the cached
Project view before the session is ready, MUST NOT send any IPC for tree data until the session is
ready, and SHALL show "Cached from {time} · Connecting…" at the top of the Project view.

##### Scenario: Reopen with cache
- WHEN the user reopens a remote project that has a cache
- THEN the cached tree with its expansion appears before the connection finishes

##### Scenario: No cache
- WHEN no cache exists for the location
- THEN the window behaves as today (opening overlay, tree loads after connect)

#### Requirement: Mutating actions disabled while cached
While the tree is a cached preview, New, Rename, Delete, Cut/Paste and drag and drop MUST be disabled.

##### Scenario: Rename while cached
- WHEN the preview is shown and the user presses the Rename shortcut on a file
- THEN nothing happens and the action is shown disabled in menus

#### Requirement: Reconcile on session ready
When the session becomes ready for the same location, the tree SHALL re-read all cached folders in one
batch, replace entries in place, keep expansion, selection and scroll position, clear the cached state
and write the cache.

##### Scenario: Entries changed on the server
- WHEN a cached folder gained file `b`, lost file `a` and renamed `c` to `d`
- THEN after reconcile the folder shows `b` and `d`, not `a` or `c`, and the selection on unchanged rows is kept

##### Scenario: Connection fails
- WHEN the connection fails or is cancelled
- THEN the cached tree stays marked stale until the existing reconnect flow succeeds or the window leaves the project

##### Scenario: Cached folder now unreadable
- WHEN a cached folder fails to read after connect
- THEN the existing "unavailable" handling applies

#### Requirement: Cache removal
The cache SHALL be removed by File › Invalidate Caches, by Remove from Recent Projects for that location,
and for every location of an SSH configuration when that configuration is deleted.

##### Scenario: Remove from Recent
- WHEN the user removes a remote project from Recent Projects
- THEN its cache file no longer exists

---

## 3. Design

### D1 — Where the preview draws (needs decision, see Open Questions)

**Recommended: a preview frame inside the opening state.** While `openingPath` is a remote location with
a cache, `Workbench` renders a `RemotePreview` frame instead of `ProjectOpening`: the islands frame with
the Project view in the left island and the existing remote progress (stage text, Cancel) in the editor
area. No `useProject.project` is faked, so no feature that reads the project or calls the backend
activates early. Alternative (rejected for now): mount the whole workbench with a stub project — every
feature would need to guard against a project with no backend, and IPC would route locally.

### Layers

1. **Rust — `src-tauri/src/commands/remote_tree_cache.rs`** (desktop only, glue + small file I/O):
   - `remote_tree_cache_read(location) -> IdeResult<Option<RemoteTreeCache>>`
   - `remote_tree_cache_write(location, cache) -> IdeResult<()>` (atomic write: temp file + rename)
   - `remote_tree_cache_delete(locations: Vec<String>) -> IdeResult<()>`
   - File: `<local_data_dir>/index/remote-tree/<sha256(location)>.json`; `{ version: 1, location, root,
     savedAtMs, expanded: [..], listings: [{ path, entries: [{ name, kind }] }] }`. Cap enforced on
     write. All on `spawn_blocking`. `trust = always` (desktop data only, no project access).
   - Registered with `desktop_domain!`; `pnpm gen:bindings`.
2. **Frontend store — `src/features/project-tree/store.ts` + new `remoteCache.ts`**:
   - State `cached: { savedAtMs: number; stale: boolean } | null`.
   - `seedFromCache(cache)`: sets root, listings, expanded, `cached`; `loadDir` / `loadVisibleDirs` are
     no-ops while `cached` (no IPC).
   - `initProjectTree`: when the new root equals the seeded root and `cached` is set, keep listings,
     expansion and selection, then call `reloadLoadedDirs([...listings.keys()])`, clear `cached`, write
     the cache.
   - Persist: debounced (2 s) after `applyFsEvent`/reloads in remote windows, and on window close.
3. **Remote flow — `src/platform/remote.ts`** (platform, not a feature): expose the opening location
   already in `useProject.openingPath`; on connect failure set `cached.stale`. The project-tree feature
   subscribes to `useProject.openingPath` to load and seed the cache (no feature-to-feature import).
4. **Workbench — `src/workbench/Workbench.tsx`**: a contribution slot "opening preview" that a feature
   may fill; project-tree contributes `RemotePreview`. Falls back to `ProjectOpening` when none.
5. **View — `ProjectView.tsx` + CSS module**: banner line from `src/ui` (existing inline notice style),
   `role="status"`, time via `Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" })`.
6. **Actions — `actions.ts` / `contextMenu.ts`**: new context key `projectTreeCached`; mutating actions
   get `when: "!projectTreeCached"`; drag and drop checks the same flag. Opening a file while cached is
   queued and replayed once the project attaches (D3).
7. **Removal**: `welcome/recent.ts:123` (Remove from Recent) and the SSH settings apply path call
   `remote_tree_cache_delete`; Invalidate Caches needs nothing (folder under `index/`).
8. **Text**: `projectTree.cachedPreview` ("Cached from {time} · Connecting…"),
   `projectTree.cachedStale` ("Cached from {time} · Not connected") in `en.json` and `zh.json`.

### File changes

| File | Change |
| :--- | :--- |
| `src-tauri/src/commands/remote_tree_cache.rs` | new: 3 commands + tests |
| `src-tauri/src/commands/mod.rs` | register domain |
| `src/bindings.ts` | regenerated |
| `src/features/project-tree/remoteCache.ts` | new: load/seed/persist/delete glue |
| `src/features/project-tree/store.ts` | `cached` state, seed, no-IPC guard, reconcile in `initProjectTree` |
| `src/features/project-tree/index.ts` | subscribe to opening location, contribute preview |
| `src/features/project-tree/RemotePreview.tsx` (+ css) | new preview frame |
| `src/features/project-tree/ProjectView.tsx` (+ css) | cached status line |
| `src/features/project-tree/actions.ts`, `contextMenu.ts` | `when: !projectTreeCached`, DnD guard |
| `src/workbench/Workbench.tsx`, `contributions.ts` | opening-preview contribution slot |
| `src/features/welcome/recent.ts`, SSH settings apply | delete cache |
| `src/platform/locales/text/en.json`, `zh.json` | 2 strings |
| tests | `remoteCache.test.ts`, store tests, Rust unit tests |

### Decisions

- D1 preview frame, not a stub project (above).
- D2 cache key = requested location string (`remoteLocation(target, path)`), the Recent list's key.
- D3 file open while cached is queued, not blocked silently; the editor opens it after attach.
- D4 cache under `index/` so Invalidate Caches removes it without new code.

### Trade-offs

- The preview frame is a second, smaller layout; it must look like the real workbench (same islands,
  tool window width from the saved layout) or the switch will flicker.
- No IPC in preview means no file icons that need the backend (project types, VCS colours) until connect.

### Open Questions

See report section 6.

---

## 4. Tasks

### 1. Rust (desktop commands)
- [x] 1.1 Add `remote_tree_cache.rs` with read/write/delete, versioned JSON, 3000-folder cap, atomic write, `spawn_blocking`. Verify: `cargo test -p openidea --lib remote_tree_cache`.
- [x] 1.2 Unit tests: round trip, corrupt file → none, old version → none, cap, delete missing file is Ok. Verify: same command.
- [x] 1.3 Register in `desktop_domain!` / `mod.rs`; `pnpm gen:bindings`. Verify: `git diff src/bindings.ts` shows only the new commands/types.

### 2. Frontend store
- [x] 2.1 `cached` state, `seedFromCache`, no-IPC guard in `loadDir`/`loadVisibleDirs`. Verify: `pnpm vitest run src/features/project-tree/store.test.ts`.
- [x] 2.2 Reconcile path in `initProjectTree` (same root + cached → keep state, `reloadLoadedDirs`, clear flag, persist). Verify: new tests for added/removed/renamed entries, selection kept.
- [x] 2.3 `remoteCache.ts`: load on remote opening location, debounced persist, persist on close, stale on failure. Verify: `pnpm vitest run src/features/project-tree/remoteCache.test.ts`.

### 3. Workbench and view
- [x] 3.1 Opening-preview contribution slot in `Workbench.tsx` / `contributions.ts`, fallback to `ProjectOpening`. Verify: `pnpm vitest run src/workbench/Workbench.test.tsx`.
- [x] 3.2 `RemotePreview` frame + cached status line in `ProjectView`. Verify: component test; screenshots Islands Light/Dark.
- [x] 3.3 `projectTreeCached` context key; `when` on mutating actions; DnD guard; queued file open. Verify: `pnpm vitest run src/features/project-tree/contextMenu.test.ts` + new action test.

### 4. Removal and text
- [x] 4.1 Delete cache on Remove from Recent and on SSH configuration delete. Verify: tests in `welcome` and settings staging.
- [x] 4.2 Strings in `en.json` / `zh.json`. Verify: `pnpm vitest run src/platform/locales/textCatalog.test.ts src/platform/i18n.test.ts`.

### 5. Verification and format/lint
- [x] 5.1 `cargo fmt --all --check`, `cargo clippy -p openidea --all-targets -- -D warnings`.
- [x] 5.2 `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm knip`, project-tree + workbench vitest.
- [x] 5.3 Runtime check against a real `openidea-server` host (`verify` skill): time to first tree row before/after; screenshots Islands Light/Dark; reconnect failure keeps stale tree.

### Implementation notes (deviations from the design)

- The preview is a separate read-only tree (`CachedTreePreview.tsx`, `ui/Tree`), not the real
  `ProjectView`: the real view's rows call the backend (JVM presentations, project types), which
  would run on the desktop before the session exists. The real view takes over at attach, seeded
  from the same cache, with "Cached from … · Refreshing…" until the batch re-read ends.
- Mutating actions: `when: … && !projectTreeCached`; drag and drop and paste go through
  `isReadOnlyPath`, which is true while cached.
- A failed or cancelled first connect returns to the Welcome page as today (no stale preview
  without a project; there is no reconnect flow for a window that never attached).
- Removal lives in `platform/remote.ts` (`forgetRemote`, `forgetSshConfigurations`) so features don't import each other.
- 5.3 done against a loopback sshd (127.0.0.1:2222, user-run) with a debug openidea-server; see Verification below.

### Verification (2026-12-07, rebased on origin/main 87a608d25)

Loopback `sshd` (macOS, user-run, key auth) + debug `openidea-server`, `fixtures/polyglot` copy, 6 cached folders.
Time from `connectRemote` to the first Project-view row (window focused, 3 runs each):

| Case | Without cache | With cache (preview row) | Live tree |
| :--- | :--- | :--- | :--- |
| Server still running | 297–299 ms | 10–11 ms | 304–305 ms |
| Cold (backend stopped) | 679–698 ms | 11–13 ms | 694–710 ms |

Refresh: files added/removed/renamed on the server while closed → preview showed the old names, then
"Refreshing…", then the live names, expansion kept. Remove from Recent (`forgetRemote`) deleted the file.
Screenshots: scratchpad `before-{light,dark}.png`, `after-1-preview-{light,dark}.png`, `after-2-live-{light,dark}.png`.
Found on the way: the trust prompt during a remote open could not be answered on the old base; fixed upstream by #8311 (branch rebased).

---

## Scope amendment (2026-12-07): Remote Host tool window

The owner's intent was the Remote Host tool window (deployment server browser, `src/features/deployment/`),
not only the Project view of SSH projects. This adds it as a second part of the initiative.

### What happens today (code read on `65e9f23df`)

- `useDeployment.trees[server]` (`store.ts`) holds root, listings and expanded folders **in memory only**.
- Each time the window shows a server in a new app session, `RemoteHostView` calls `ensureRoot`
  (`remoteHost.ts:52`): `deployServerRoot` (connect, resolve root, mappings), then `remoteList(root)`.
  The view shows only "Connecting…" until both answer. Expanded folders are forgotten between sessions,
  so each one costs another `remoteList` when the user opens it again.
- Refresh (`refreshAll`, `remoteHost.ts:73`) first **clears all listings**, so the tree goes blank and
  rebuilds folder by folder: this also reads as "slow".

### Design (reuses the #8677 cache)

- Same desktop commands and file format: `remote_tree_cache_{read,write,delete}` with
  `location = "deploy:" + server id + ":" + hash(sourceKey)`. `sourceKey` already covers connection,
  root path, mappings and project root, so another server config or project never reads a wrong cache.
  `RemoteEntry` ↔ `RemoteTreeEntry` mapping (isDir/isSymlink → kind; mtime seconds ↔ ms; permissions
  kept as an optional field: one new optional field in `RemoteTreeEntry`, format version stays 1).
- Show: when the window shows a server whose tree is empty in memory, read the cache; if found, seed
  root, listings and expanded at once with the status line "Cached from {time} · Connecting…".
- Reconcile: after `deployServerRoot`, if the resolved root equals the cached root, re-read the cached
  folders in one batch and replace them in place (expansion and selection kept); otherwise drop the
  cache and load as today.
- Refresh no longer clears listings first: it re-reads in place (fixes the blank flash).
- While cached: New Folder, Rename, Delete, Upload, drop and Sync are disabled (guard in `remoteHost.ts`
  operations and the view's toolbar/menu); Open/Download wait for the connection.
- Persist: debounced 2 s on listings/expanded changes; also persists expansion across sessions (new).
- Removal: deleting a deployment server (settings apply) and Invalidate Caches (`index/`).
- Failure: connection error keeps the cached tree, marked "Not connected", with the existing Retry.

### Delivery

CLAUDE.md asks for one problem per PR. Proposed: a second issue ("Remote Host: show the cached tree
while the server connects") and branch `feat/<n>-remote-host-cached-tree`, stacked on
`feat/8677-remote-cached-project-tree` (it reuses its Rust commands), PR opened after #8677's.

### Tasks (Remote Host)

- [x] R1 Rust: optional `permissions` in `RemoteTreeEntry`; test that version-1 files without it still read. Verify: `cargo test -p openidea --lib remote_tree_cache`.
- [x] R2 `deployment/remoteCache.ts`: key, mapping, read/seed, debounced persist, delete on server removal. Verify: vitest.
- [x] R3 `remoteHost.ts`: seed in `ensureRoot`, reconcile after root resolve, in-place `refreshAll`, guards while cached. Verify: `remoteHost.test.ts` (seed, reconcile added/removed/renamed, other root drops cache, refresh keeps rows).
- [x] R4 `RemoteHostView.tsx`: status line (reuse the #8677 strings), disabled actions while cached. Verify: component test.
- [x] R5 Settings: deleting a deployment server deletes its caches. Verify: staging test.
- [x] R6 Checks + runtime: loopback sshd as an SFTP deployment server; time to first row before/after; screenshots Light/Dark.

### Delivery status (2026-12-07)

- PRs (draft): l0ng-ai/openidea#8697 (#8677), l0ng-ai/openidea#8698 (#8688, stacked on #8697).
- Screenshots: fork branch `dani/pr-assets` (797769b1).
- Both merged into dani/main for the dogfood build.
