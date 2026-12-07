# GH-8240 — FTP stat falls back to CWD when the parent folder can't be listed

- Ticket: https://github.com/l0ng-ai/openidea/issues/8240
- Branch: `fix/ftp-stat-cwd-fallback-8240` (base `l0ng-ai/openidea` `main` @ `68ffce634`)
- Type: Bug · Layers: BE, TEST
- Status: approved 2026-12-05 (D1 = include 550); code written, tests, fmt, clippy pass; bunny.net evidence pending

## 1. Proposal

### Why

FTP deployment does not work on servers that lock the user into a folder but show its real path
(bunny.net Edge Storage, many hosting providers). After login the user is in `/zone/`. The server
lists `/zone/` and folders below it, but refuses `LIST /` with `450 Requested file action not taken`.

FTP has no portable "stat" command. `FtpFs::stat` (`crates/ide-ssh/src/ftp.rs:172-192`) finds a
path's entry by listing its **parent** folder. For the root folder `/zone`, the parent is `/`, so
`stat("/zone")` fails. `FsConnection::test` (`crates/ide-ssh/src/filesystem.rs:243`) calls `stat`
first, so **Test Connection** fails with `/: 450 …`, and so does **Browse Remote Host**.

### In scope

- `FtpFs::stat`: keep listing the parent. Only when that listing fails, try `CWD <path>` (the
  existing private `is_dir`). If `CWD` succeeds, return a folder entry with no size, time or
  permissions. If it fails, return what `stat` returns today for that failure.
- A unit test in `ftp.rs` with an in-process fake FTP server (tokio only) that replays the
  bunny.net conversation from the ticket.

### Out of scope

- SSH Configurations "timed out" when the port is an FTP server (separate issue).
- Deployment **+ › Server** asking for the protocol first (separate issue, needs a decision).
- File times on servers without `MDTM` / `MLST`.

### Drift reconciliation (ticket text → code on `main` @ `68ffce634`)

| Ticket says | Code now | Effect |
| :--- | :--- | :--- |
| `stat` at `ftp.rs:167-185` | `is_dir` at 167, `stat` at 172-192 | Line numbers only; logic is as described |
| `FsConnection::test` at `filesystem.rs:243` | Same | None |
| "On `Err(e)` that is not `NotFound`" | `err()` maps reply `550` to `NotFound`; `stat` turns `NotFound` into `Ok(None)` ("Folder does not exist") | A chroot-like server that answers `LIST /` with `550` would still fail. See decision D1 |
| Fake server uses `tokio` only | `ide-ssh` dev-dependency `tokio` has `rt-multi-thread, macros`; `net` comes from feature unification (suppaftp) | Add `net` and `io-util` to the dev-dependency features so the test does not rely on another crate's features. Not a new dependency |

## 2. Spec (behaviour)

### Requirement: FTP stat works when the parent folder can't be listed

`FtpFs::stat(path)` MUST return the entry of `path` when its parent folder can be listed, with no
extra FTP commands compared with today. When listing the parent fails, `stat` MUST try `CWD <path>`
and MUST return a folder entry when `CWD` succeeds. When `CWD` also fails, `stat` MUST return the
same result as today for the listing failure (the original listing error, or `Ok(None)` for
`NotFound`), never the `CWD` error.

#### Scenario: login folder whose parent is refused

- WHEN the server refuses `LIST /` with `450` and accepts `CWD /zone`
- THEN `stat("/zone")` returns `Some` entry with `is_dir = true`, `size = 0`, `mtime = None`,
  empty `permissions`, name `zone`, path `/zone`

#### Scenario: parent listing works

- WHEN `LIST /zone` succeeds and contains folder `data`
- THEN `stat("/zone/data")` returns the entry from the listing (unchanged behaviour), and no `CWD`
  is sent for it

#### Scenario: both fail

- WHEN `LIST /` fails with `450` and `CWD /missing` fails with `550`
- THEN `stat("/missing")` returns the error `/: 450 Requested file action not taken`

#### Scenario: parent answers 550 (D1)

- WHEN `LIST <parent>` fails with `550` (`NotFound`) and `CWD <path>` succeeds
- THEN `stat` returns a folder entry; when `CWD` fails, `stat` returns `Ok(None)` as today

#### Scenario: connection still usable

- WHEN `stat("/zone")` used the `CWD` fallback
- THEN `list("/zone")` still returns `data` (listings use absolute paths, so the changed current
  folder does not matter)

## 3. Design

### BE — `crates/ide-ssh/src/ftp.rs`

```rust
let name = &path[dir.len()..].trim_start_matches('/');
match self.list(dir).await {
    Ok(entries) => Ok(entries.into_iter().find(|e| e.name == *name)),
    // Servers that lock the user into a folder may refuse to list its parent.
    Err(e) => {
        if self.is_dir(path).await {
            return Ok(Some(RemoteEntry { name: (*name).to_owned(), path: path.to_owned(), is_dir: true,
                is_symlink: false, size: 0, mtime: None, permissions: String::new() }));
        }
        if e.kind == ErrorKind::NotFound { Ok(None) } else { Err(e) }
    }
}
```

The folder entry literal also appears in the `/` branch; a small `fn folder(name, path) -> RemoteEntry`
helper removes the duplicate.

### TEST — `ftp.rs` `tests` module

`#[tokio::test]` `stat_falls_back_to_cwd_when_parent_listing_is_refused`:

- Fake server on `127.0.0.1:0` (`tokio::net::TcpListener`), one control connection, replies line by
  line: `220` greeting; `USER`→`331`; `PASS`→`230`; `TYPE`→`200`; `PWD`→`257 "/zone/" …`;
  `FEAT`→`211-…` / ` UTF8` / `211 End` (no `MLST`, no `MDTM`); `CWD /zone`, `/zone/`,
  `/zone/data`→`250`, other `CWD`→`550`; `PASV`→ bind a data listener, reply
  `227 Entering Passive Mode (127,0,0,1,p1,p2)`; `LIST /`→`450`; `LIST /zone` or `/zone/`→`150`,
  one POSIX line `drwxr-xr-x 1 zone zone 0 Jan 01 00:00 data` on the data connection, close, `226`;
  `QUIT`→`221`; else `502`. It also records the commands it received.
- Connect with `FtpFs::connect(&FtpConnection { host: "127.0.0.1", port: Some(p), user: "zone",
  passive: true }, false, Some("pw".into()))`.
- Asserts: the four scenarios above; for `stat("/zone/data")` the recorded commands contain no
  `CWD /zone/data`.
- Fails on `main` (`stat("/zone")` returns the `450` error) and passes with the fix.

### Files

| File | Change |
| :--- | :--- |
| `crates/ide-ssh/src/ftp.rs` | Fallback in `stat`, `folder` helper, fake-server test |
| `crates/ide-ssh/Cargo.toml` | dev-dependency `tokio` features + `net`, `io-util` |

### Non-functional

- No IPC, bindings, UI, text catalog or settings change. No new dependency.
- Extra FTP traffic only on the failure path (one `CWD`).
- Works the same through `openidea-server` (the code runs in `ide-ssh` on whichever side connects).

### Decisions

- **D1 (confirmed):** apply the fallback to every listing failure, including `NotFound` (`550`). The
  ticket limits it to non-`NotFound` errors. Including `550` covers servers that answer `LIST /`
  with `550`, costs one `CWD` only on a failure path, and keeps today's result (`Ok(None)`) when
  `CWD` also fails.

### Open questions

- D1 above: confirm, or keep the ticket's narrower rule.
- This machine has no Rust toolchain (`cargo`/`rustup` not found). Install it (`mise install`, or
  rustup) before implementation so the test, `fmt` and `clippy` can run.

## 4. Tasks

- [x] 1.1 BE: write the fake-FTP-server test in `ftp.rs`; add `net`, `io-util` to the `tokio`
      dev-dependency. Verify: `cargo nextest run -p ide-ssh ftp::tests` fails on the unfixed code
      with `/: 450 …`.
- [x] 1.2 BE: add the `CWD` fallback and `folder` helper in `FtpFs::stat`. Verify: the new test passes.
- [x] 2.1 TEST: `cargo nextest run -p ide-ssh` all pass.
- [x] 2.2 Format/lint: `cargo fmt --all --check`, `cargo clippy -p ide-ssh --all-targets -- -D warnings`.
- [x] 2.3 Evidence: before/after against bunny.net (Test Connection message, Remote Host listing) for
      the PR's **How it was verified**.

## Refinement (2026-12-05, after bunny.net testing)

- **D2 (confirmed):** `stat` of the login folder (`PWD` reply) uses `CWD` only and never lists
  its parent. Reason: on bunny.net over FTPS, a refused `LIST /` leaves the session unable to
  open the next data connection, so Test Connection hung on the `list` after `stat`.
  Callers use only `is_dir` for folders, so the missing size/time/permissions change nothing.
- Verified with a local probe on bunny.net: FTP and FTPS, `list` before and after `stat` both
  return `["data", "images"]`; `stat` 104–109 ms. Commit `35d11d1d7`.
- **D3 (2026-12-05):** `FtpFs::list` sends folder paths with a trailing `/`. bunny.net answers
  `LIST /financialbreaker` with 450 (remote folder picker) and lists `LIST /financialbreaker/`.
  Always, not as a retry: a refused listing breaks the FTPS session. Verified with the probe on
  bunny.net (FTP and FTPS, path without slash). Commit `dce88b823`.
- App check (dogfood build of `dce88b823`): Test Connection, Root path › Browse… and Browse Remote Host work on bunny.net (user, 2026-12-05).
