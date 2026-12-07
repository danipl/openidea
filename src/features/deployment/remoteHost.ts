/** Remote Host tool window operations: list, open, create, rename, delete and download remote files. */
import { tx, txTemplate } from "@/platform/i18n";
import { choosePath, choosePaths } from "@/platform/choosePath";
import { call, commands, isCancelled, nextRequestId, type RemoteEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deploymentConnection, deploymentSecretKey, type DeploymentServerValid } from "@/platform/remoteSettings";
import { copyText } from "@/ui";
import { editorService, notifications, projectViewSelection } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import { downloadPaths, downloadRemoteInto, openComparison, showReport } from "./actions";
import { joinRemote, localPathForRemote, remoteName, remoteParent } from "./model";
import { cachedState, readCache } from "./remoteCache";
import { withSsh } from "./ssh";
import { EMPTY_TREE, patchTree, useDeployment, type RemoteTreeState } from "./store";

const errorText = (e: unknown) => txTemplate(e instanceof Error ? e.message : String(e));

export const sourceKey = (server: DeploymentServerValid) =>
  JSON.stringify([deploymentConnection(server), server.rootPath, server.mappings, useProject.getState().project?.root]);

const tree = (server: string) => useDeployment.getState().trees[server] ?? EMPTY_TREE;

function sortEntries(entries: RemoteEntry[]): RemoteEntry[] {
  return [...entries].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

function fail(title: string, e: unknown) {
  notifications().notify({ level: "error", title, body: errorText(e), group: "tools", key: "deployment.remoteHost" });
}

/** Whether the tree shows the server's cached listings: changes wait for the live tree. */
const isCached = (server: DeploymentServerValid) => tree(server.id).cached !== null;

/** Resolves once the tree is live (true), or false when the connection failed meanwhile. */
function whenLive(server: string): Promise<boolean> {
  const settled = (t: RemoteTreeState) => (t.cached === null ? true : t.error !== null ? false : null);
  const now = settled(tree(server));
  if (now !== null) return Promise.resolve(now);
  return new Promise((resolve) => {
    const unsubscribe = useDeployment.subscribe((s) => {
      const result = settled(s.trees[server] ?? EMPTY_TREE);
      if (result === null) return;
      unsubscribe();
      resolve(result);
    });
  });
}

export async function loadFolder(server: DeploymentServerValid, path: string) {
  const source = sourceKey(server);
  try {
    const entries = await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteList(deploymentConnection(server), path)),
    );
    if (tree(server.id).source !== source) return;
    patchTree(server.id, (t) => {
      const folderErrors = { ...t.folderErrors };
      delete folderErrors[path];
      return { listings: { ...t.listings, [path]: sortEntries(entries) }, folderErrors };
    });
  } catch (e) {
    if (tree(server.id).source !== source) return;
    patchTree(server.id, (t) =>
      path === t.root ? { error: errorText(e) } : { folderErrors: { ...t.folderErrors, [path]: errorText(e) } },
    );
  }
}

const connecting = new Map<string, Promise<void>>();

/**
 * Resolves the server root and mappings, then lists the root. While the server connects, a tree
 * cached in an earlier session shows at once; once connected, its folders are read again in one
 * batch and replaced in place (a different root drops it).
 */
export function ensureRoot(server: DeploymentServerValid, force = false): Promise<void> {
  const key = `${server.id}\0${sourceKey(server)}`;
  const running = connecting.get(key);
  if (running && !force) return running;
  const run = connect(server, force).finally(() => {
    if (connecting.get(key) === run) connecting.delete(key);
  });
  connecting.set(key, run);
  return run;
}

async function connect(server: DeploymentServerValid, force: boolean) {
  const source = sourceKey(server);
  if (tree(server.id).source !== source) patchTree(server.id, { ...EMPTY_TREE, source });
  const current = tree(server.id);
  if (current.root && !force && current.listings[current.root] && !current.cached) return;
  patchTree(server.id, { error: null });
  const seed = current.root
    ? Promise.resolve()
    : readCache(server.id, source).then((cache) => {
        const t = tree(server.id);
        if (cache && t.source === source && !t.root) patchTree(server.id, cachedState(cache));
      });
  try {
    const resolving =
      current.root && !force && !current.cached
        ? Promise.resolve({ root: current.root, mappings: current.mappings })
        : withSsh(deploymentSecretKey(server), () => call(commands.deployServerRoot(server.id)));
    const [resolved] = await Promise.all([resolving, seed]);
    if (tree(server.id).source !== source) return;
    const shown = tree(server.id);
    if (shown.cached && shown.root !== resolved.root) {
      // The server's root moved since the cache was saved: start over from the live root.
      patchTree(server.id, { ...EMPTY_TREE, source, ...resolved });
      await loadFolder(server, resolved.root);
      return;
    }
    patchTree(server.id, resolved);
    if (!shown.cached) {
      await loadFolder(server, resolved.root);
      return;
    }
    await Promise.all(Object.keys(shown.listings).map((p) => loadFolder(server, p)));
    const after = tree(server.id);
    if (after.source === source && !after.error) patchTree(server.id, { cached: null });
  } catch (e) {
    await seed;
    if (tree(server.id).source !== source) return;
    patchTree(server.id, { error: errorText(e) });
  }
}

/** Reloads the root and the expanded folders. */
export async function refreshAll(server: DeploymentServerValid) {
  const t = tree(server.id);
  if (!t.root || t.source !== sourceKey(server) || t.cached) return ensureRoot(server, true);
  // Read again in place: the rows stay while each folder's new listing replaces its old one.
  patchTree(server.id, { error: null });
  await loadFolder(server, t.root);
  await Promise.all([...t.expanded].map((p) => loadFolder(server, p)));
}

export async function openRemote(server: DeploymentServerValid, entry: RemoteEntry) {
  if (!(await whenLive(server.id))) return;
  try {
    const local = await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteOpen(deploymentConnection(server), entry.path)),
    );
    await editorService().openFile(local, { focus: true });
  } catch (e) {
    fail(`Cannot open ${entry.name}`, e);
  }
}

export async function newFolder(server: DeploymentServerValid, parent: string) {
  if (isCached(server)) return;
  const name = await promptInput({
    title: "New Folder",
    label: "Name:",
    validate: (v) => (!v.trim() ? "Enter a name" : /\//.test(v) ? "A name cannot contain “/”" : null),
  });
  if (!name) return;
  try {
    await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteMkdir(deploymentConnection(server), joinRemote(parent, name))),
    );
    patchTree(server.id, (t) => ({ expanded: new Set([...t.expanded, parent]) }));
    await loadFolder(server, parent);
  } catch (e) {
    fail("Cannot create folder", e);
  }
}

export async function renameEntry(server: DeploymentServerValid, entry: RemoteEntry) {
  if (isCached(server)) return;
  const name = await promptInput({
    title: "Rename",
    label: "New name:",
    initial: entry.name,
    validate: (v) => (!v.trim() ? "Enter a name" : /\//.test(v) ? "A name cannot contain “/”" : null),
  });
  if (!name || name === entry.name) return;
  const parent = remoteParent(entry.path);
  try {
    await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteRename(deploymentConnection(server), entry.path, joinRemote(parent, name))),
    );
    await loadFolder(server, parent);
  } catch (e) {
    fail(`Cannot rename ${entry.name}`, e);
  }
}

export async function deleteEntries(server: DeploymentServerValid, entries: RemoteEntry[]) {
  if (!entries.length || isCached(server)) return;
  const ok = await confirm({
    title: "Delete",
    message: txTemplate(
      entries.length === 1
        ? entries[0]!.isDir
          ? `Delete folder “${entries[0]!.path}” from the server?`
          : `Delete file “${entries[0]!.path}” from the server?`
        : `Delete ${entries.length} items from the server?`,
    ),
    ok: "Delete",
    icon: "warning",
  });
  if (!ok) return;
  const parents = new Set<string>();
  for (const entry of entries) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each delete reports its own failure and SSH remedies can prompt interactively; parents is shared state collected in entry order.
      await withSsh(deploymentSecretKey(server), () =>
        call(commands.remoteDelete(deploymentConnection(server), entry.path)),
      );
      parents.add(remoteParent(entry.path));
    } catch (e) {
      fail(`Cannot delete ${entry.name}`, e);
    }
  }
  await Promise.all([...parents].map((p) => loadFolder(server, p)));
}

/** Downloads mapped entries to their local paths; unmapped ones are reported. */
export async function downloadToProject(server: DeploymentServerValid, entries: RemoteEntry[]) {
  const projectRoot = useProject.getState().project?.root;
  if (!projectRoot) return;
  await ensureRoot(server, true);
  const { root, mappings } = tree(server.id);
  if (!root || tree(server.id).error) return;
  const locals: string[] = [];
  const unmapped: string[] = [];
  for (const e of entries) {
    const local = localPathForRemote(e.path, mappings);
    if (local) locals.push(local);
    else unmapped.push(remoteName(e.path));
  }
  if (unmapped.length)
    notifications().notify({
      level: "warning",
      title: "Not mapped to a project path",
      body: unmapped.join(", "),
      group: "tools",
      key: "deployment.unmapped",
    });
  if (locals.length) await downloadPaths(server, locals);
}

/** Sync with Local…: compares the remote `path` with the local folder or file its mapping gives. */
export async function syncWithLocal(server: DeploymentServerValid, path: string) {
  await ensureRoot(server);
  const { root, mappings } = tree(server.id);
  if (!root || tree(server.id).error) return;
  const local = localPathForRemote(path, mappings);
  if (!local) {
    notifications().notify({
      level: "warning",
      title: "Not mapped to a project path",
      body: remoteName(path),
      group: "tools",
      key: "deployment.unmapped",
    });
    return;
  }
  await openComparison(server, [local]);
}

/** Download to…: the entries into a chosen local folder (the Project view's selected folder, or
 *  the project root, preselected), without the server path above them. */
export async function downloadTo(server: DeploymentServerValid, entries: RemoteEntry[]) {
  if (!entries.length || !(await whenLive(server.id))) return;
  const target = await choosePath({
    directory: true,
    title: tx("Download to"),
    defaultPath: (await defaultDownloadFolder()) ?? undefined,
  });
  if (typeof target !== "string") return;
  await downloadRemoteInto(
    server,
    entries.map((e) => e.path),
    target,
  );
}

async function defaultDownloadFolder(): Promise<string | null> {
  const selected = projectViewSelection()[0];
  if (selected) {
    const kind = await call(commands.fsEntryKind(selected)).catch(() => null);
    if (kind === "dir") return selected;
    if (kind === "file") return selected.replace(/[\\/][^\\/]*$/, "");
  }
  return useProject.getState().project?.root ?? null;
}

export const copyRemotePath = (entry: RemoteEntry) => void copyText(entry.path);

/** Ad-hoc uploads deliberately do not consult project mappings or deployment exclusions. */
export async function uploadLocalInto(server: DeploymentServerValid, paths: string[], target: string) {
  if (!paths.length || isCached(server)) return;
  const connection = deploymentConnection(server);
  const source = sourceKey(server);
  let started = false;
  try {
    const entries = await withSsh(deploymentSecretKey(server), () => call(commands.remoteList(connection, target)));
    const names = new Set(
      paths.map((path) =>
        path
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/)
          .pop(),
      ),
    );
    const count = entries.filter((entry) => names.has(entry.name)).length;
    const replace = count > 0;
    if (
      replace &&
      !(await confirm({
        title: "Replace Existing Files?",
        message:
          count === 1
            ? tx("An item with the same name already exists in {path}. Replace files and merge folders?").replace(
                "{path}",
                target,
              )
            : tx("{count} items already exist in {path}. Replace files and merge folders?")
                .replace("{count}", String(count))
                .replace("{path}", target),
        ok: "Replace",
        icon: "warning",
      }))
    )
      return;
    const request = nextRequestId();
    started = true;
    const report = await withSsh(deploymentSecretKey(server), () =>
      call(commands.remoteUploadInto(connection, paths, target, replace, request)),
    );
    showReport(report, "upload", server);
  } catch (error) {
    if (!isCancelled(error)) fail("Cannot upload files", error);
  } finally {
    if (started && tree(server.id).source === source) {
      const expanded = [...tree(server.id).expanded].filter((path) => path.startsWith(`${target.replace(/\/$/, "")}/`));
      await Promise.all([target, ...expanded].map((path) => loadFolder(server, path)));
    }
  }
}

export async function chooseUploadFiles(server: DeploymentServerValid, target: string) {
  const paths = await choosePaths({ directory: false, title: tx("Upload Files") });
  await uploadLocalInto(server, paths, target);
}

export async function chooseUploadFolder(server: DeploymentServerValid, target: string) {
  const path = await choosePath({ directory: true, title: tx("Upload Folder") });
  if (path) await uploadLocalInto(server, [path], target);
}
