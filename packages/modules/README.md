# @jarvis/modules

Offline module management for the Jarvis engine. It can:

- scaffold and validate a developer module
- pack a module into a deterministic artifact
- search a pinned local catalog
- install a verified module into a private store
- enable, approve, update, roll back and remove modules
- give the host a snapshot of active modules that it can invalidate

The package never downloads anything. It never runs module files or lifecycle scripts, and it starts no process. Importing it does no work. Ordinary conversation does not need it: if a catalog or store is broken, only module commands fail.

The only manifest contract is the SDK's `ModuleManifest` (`@jarvis/sdk`, entry file `jarvis.module.json`). This package does not define a second one.

## Module content rules

These rules apply in the same way to a developer directory, an artifact and an installed copy:

- At most 256 files, 4 MiB per file and 8 MiB in total.
- At most 2,048 entries, counting files and distinct directory prefixes. This accommodates all 256-file layouts within the SDK's eight-segment path limit. Filesystem traversal uses the same budget and also counts empty directories and encountered hidden names before skipping them. Exceeding either file or entry budget returns `too_many_files` during source traversal. Empty directories and skipped hidden metadata are not stored in artifacts.
- Every path must pass `isSafeModulePath`: relative, forward slashes, no `.` or `..` segments, portable names and at most 8 segments.
- Paths and directory names must be unique regardless of letter case. A file may not also be a directory prefix of another path.
- `jarvis.module.json` must exist at the root, be valid UTF-8 and pass `parseModuleManifestJson`.
- Every skill path must point to a non-executable file. Each skill is UTF-8 Markdown of at most 32 KiB, and all skills of a module together are at most 64 KiB. Control characters and bidirectional overrides are refused; tabs and line breaks are allowed.
- Every `stdio` command must point to a file marked executable. Any other executable file is refused.
- Symbolic links, devices, sockets and pipes are refused.

In a developer directory, entries whose name starts with `.` (such as `.git`) are skipped at every level.

## Artifact format (`.jmod`, format version 1)

An artifact is one UTF-8 JSON document of at most 12 MiB, followed by a single newline. It is written exactly as `JSON.stringify` writes the object below, with no extra whitespace and with keys in this order:

```json
{"format":"jarvis-module-artifact","formatVersion":1,"module":"<id>","version":"<semver>","files":[{"path":"bin/server","executable":true,"size":17,"sha256":"<hex>","data":"<base64>"}]}
```

- `files` is sorted by path in strictly ascending code-unit order. It must contain `jarvis.module.json`.
- `data` is standard padded base64. `size` and `sha256` must match the decoded bytes.
- `module` and `version` must equal the manifest's `id` and `version`.
- Only this exact encoding is accepted. Re-encoding the decoded content must reproduce the file byte for byte, so whitespace changes, reordered keys and duplicate keys are all refused. As a result, one module content has exactly one digest.
- The artifact digest is the lowercase hex SHA-256 of the whole file. `packModule` produces identical bytes for identical input, so a catalog repository can rebuild and check its digests.

## Catalog format (`catalogVersion` 1)

A catalog is a local JSON file of at most 1 MiB. Artifact paths are relative to the catalog file's directory and must pass `isSafeModulePath`. URLs and `..` are refused. Unknown fields are refused.

```json
{
  "catalogVersion": 1,
  "modules": [
    {
      "id": "example.timer",
      "name": "Timer",
      "summary": "Sets spoken timers.",
      "versions": [
        {
          "version": "1.0.0",
          "artifact": "artifacts/example.timer-1.0.0.jmod",
          "sha256": "<artifact sha256>",
          "engine": { "minimum": "0.1.0", "below": "0.2.0" }
        }
      ]
    }
  ]
}
```

Additional limits:

- At most 512 modules, each with at most 32 versions.
- Module ids are unique, and versions within a module are unique.
- `engine` must equal the manifest's `engine` range exactly. Installation checks this.

To pin a whole catalog, pass its SHA-256 to `loadCatalog`.

## API for the CLI

```ts
import {
  loadCatalog, ModuleStore, packModule, readArtifact, resolveCatalogInstall,
  scaffoldModule, searchCatalog, validateModuleDirectory,
} from "@jarvis/modules";

// Authoring (offline, nothing is executed)
await scaffoldModule("/abs/dev/timer", { id: "example.timer", name: "Timer", summary: "…" });
await validateModuleDirectory("/abs/dev/timer");                   // manifest, files, compatibility
await packModule("/abs/dev/timer", "/abs/out/example.timer-1.0.0.jmod"); // never overwrites
await readArtifact("/abs/out/example.timer-1.0.0.jmod");           // inspect: digest + content

// Catalog
const catalog = await loadCatalog("/abs/catalog/catalog.json", { sha256 /* optional pin */ });
searchCatalog(catalog.value, "timer");                              // bounded, sorted, compatibility
const pin = resolveCatalogInstall(catalog.value, "example.timer", { version: "1.0.0" });

// Store: an absolute physical path (no symbolic links), for example $XDG_DATA_HOME/jarvis/modules
const store = (await ModuleStore.open(root)).value;
await store.install(pin.value);                  // or { module, version, sha256, artifactFile, source: { kind: "local" } }
await store.enable("example.timer");             // re-verifies files and compatibility
await store.approve("example.timer", "timers", sha256OfInstalledArtifact);
store.snapshot();                                // synchronous, never reads disk or a catalog
await store.revoke("example.timer", "timers");
await store.disable("example.timer");
await store.update(otherPin);                    // newer or older (rollback)
await store.remove("example.timer");
await store.verify("example.timer");             // re-check installed files
await store.refresh();                           // pick up changes made by another process
```

Fallible operations return `Result<T>`, which is either `{ ok: true, value }` or `{ ok: false, error: { code, path?, issues?, errno? } }`. Check `ok` before reading `value` in application code. `searchCatalog`, `snapshot`, `list` and `isCurrent` return their values directly. Error codes are fixed strings, and an error never contains file contents.

## Store behaviour

**Layout.** Under the store root, which has mode 0700:

- `state.json` (mode 0600) holds the installed records and is replaced atomically.
- `lock` holds the process id of the current writer.
- `packages/<id>/<artifact sha256>/` holds the extracted files. Directories are 0700, the declared commands are 0700 and every other file is 0600.
- `staging/` holds extractions that are still in progress.

**Serialization.** Mutations queue within one store instance. Across instances and processes, the exclusive lock file refuses overlap with `busy`. Existing locks are never taken over automatically. After a crash, stop every store user, verify that none can restart, and only then remove the store's `lock` file before reopening. Never remove a lock while a process may still be using the store.

**Recovery.** Every mutation first removes leftover staging directories, temporary state files and package directories that no record references. It then reconciles memory with the state on disk.

**Install and update.**

- The artifact's digest is checked before the file is parsed. After that, its content, its identity against the pin, the catalog's engine range and engine compatibility are all checked.
- Files are extracted into `staging/`, moved into place and read back through the installed-content validator before the state is written. A preparation failure leaves the previous state, files, approvals and snapshot entry usable. After an ambiguous state write, the store reads back state before deciding whether the new version committed.
- A failed state write keeps both version directories for reconciliation. The store reloads readable state and verifies it, or withdraws active entries if state cannot be read. The next recovery removes only versions that the readable state does not reference.
- A successful install or update leaves the module disabled and clears all approvals.

**Enable.** Every installed file is re-verified: the exact file set, regular files only, owned by the current user, no group or other access, the recorded execute bit, size and SHA-256. The manifest and skills are then read again from those verified bytes. The canonical artifact is reconstructed and its digest must still match the approved identity. A mismatch marks the module `damaged`, and it never becomes active.

**Approvals.** `approve` needs the artifact digest that the approving interface showed the person, so an approval cannot carry over to content the person never saw. An approval puts a tool into the snapshot. It does not grant permission at runtime: the host must still obtain grants and trusted confirmations from `@jarvis/security`'s `ToolExecutor`, and must recheck them when a tool runs.

**Snapshot.** Each `ActiveModule` includes:

- `skills`, as `untrustedText` that guides the model and never grants authority.
- `mcpServers`, filtered to approved tools only. The full manifest is not included.
- `settings` and `limits`.
- the absolute `moduleDirectory`.
- a `signal`.

**Invalidation.** Disable, remove, update, revoke and integrity failure all abort the entry's `signal`. They also publish a new snapshot to subscribers synchronously, before the change is written. Users must stop when the signal aborts, and can call `isCurrent` to check an entry. If the write then fails, the store reloads the state from disk under new signals.

A failed state read, ownership check or recovery also withdraws every active entry. Approval re-verifies the affected module before exposing any additional tool. Verification is explicit at open, refresh, enable, approve and verify. The store has no file watcher.

## Offline installation and rollback

1. On a connected machine, or from the catalog repository, copy the catalog file and the artifacts it names into one directory.
2. Run `loadCatalog`, optionally pinned to the digest of a catalog you have reviewed. Then run `resolveCatalogInstall`, followed by `store.install`. For an artifact outside any catalog, show the person the result of `readArtifact`, including its digest, then install with `source: { kind: "local" }` and that digest.
3. Run `enable`, then `approve` for each capability the person accepts.
4. To roll back, run `store.update` with the earlier version's pin. You need to keep the earlier artifact file, because the store does not keep superseded versions. The rolled-back module is disabled again and needs a fresh enable and fresh approvals.

## Known limits

- The store root path may not contain symbolic links. The CLI should resolve them before calling `ModuleStore.open`.
- A running engine sees changes another process made only after `refresh()` or its next mutation. To make sure in-flight users are aborted immediately, route module commands through the running engine.
- The cross-process lock is advisory. It assumes one user's processes behave cooperatively.
- Filesystem checks reject observed links, changed ownership, exposed modes and changed bytes. Node's path-based filesystem calls cannot prevent a malicious process with the same user identity from replacing ancestors between checks. Run the host under a trusted user and re-verify before launching installed code. A pinned digest establishes content identity, not publisher trust or a sandbox.
- State replacement is atomic on the local filesystem. Files and containing directories are flushed, but a successful readback after a flush error establishes the visible state only, not survival across power loss. Keep the pinned artifacts for recovery.
- Invalid engine versions fail closed. Catalog search returns no results for an invalid engine version or a nonfinite limit; source validation and catalog resolution return `incompatible_engine`.

## Authoring executable and skill modules

Timer and English Coach use the same SDK manifest and artifact formats. Place the manifest at `jarvis.module.json`, Markdown under a path such as `skills/overview.md`, and any executable under a path such as `bin/server`. Declare each skill's exact path in `skills`. Declare every executable in an MCP server's `stdio` transport, with a direct argument vector in `args`. Mark only those command files executable before packing. No shell is added by the store. Bundle required code and data as regular non-executable files within the same size limits. Hidden files are excluded when packing.

The host resolves an installed command from `active.moduleDirectory` and the approved server's `transport.command`, rather than the author's source directory. Verify the store, obtain a fresh snapshot, reject an aborted signal, and pass that signal to the process supervisor. The executable's bytes and execute bit are covered by the artifact pin and installed verification. Choosing an interpreter, enforcing OS restrictions, granting capabilities, validating MCP tool schemas and actually starting a process belong to the host and executor.

Adding a capability to the manifest requests it only. Approve its id against the exact installed artifact digest to expose its tools. A version update or rollback disables the module and clears all approvals. Skill text stays untrusted and may never approve an action, read private data or broaden a grant. For an English Coach that only supplies instructions, a skill-only module needs no executable or capability. A Timer that exposes a tool declares its capability and MCP tool explicitly. Neither module gets an engine-specific install path.
