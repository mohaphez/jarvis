# External module management

M7 and M8 support library, checked December 17, 2026 with synthetic local modules on Linux and Node 22.22.3. The engine can author, pin, install and manage external module content through `@jarvis/modules`. No production command or host uses this package yet. Installing a module starts no process and grants no runtime permission. A live Timer, English Coach, module sandbox and marketplace remain separate work.

## Entry points and ownership

- [`@jarvis/modules`](../../packages/modules/README.md) documents the public interface, `.jmod` artifact, pinned local catalog, content limits and executable authoring contract.
- [`@jarvis/sdk` manifest](../../packages/sdk/src/manifest.ts) remains the sole manifest authority. It declares skills, MCP transports, requested capabilities, settings and limits.
- [`content.ts`](../../packages/modules/src/content.ts) applies one content rule to author directories, artifacts and installed bytes. [`artifact.ts`](../../packages/modules/src/artifact.ts) owns the canonical encoding. [`store.ts`](../../packages/modules/src/store.ts) owns private state, installation and active snapshots.
- The next consumers are the owner terminal and engine host. They resolve commands inside `ActiveModule.moduleDirectory`, stop users on its abort signal and obtain actual grants through the existing executor. This package never imports module code into the engine.

## Invariants and decisions

The lifecycle is absent, installed disabled, enabled, and removed. An incompatible or damaged installation is never active. Installation, update and rollback leave the module disabled with no approvals. Enabling exposes bounded untrusted skills. Approving a capability against the exact artifact digest exposes only that capability's declared tools. It does not authorize an invocation. [Permission rules](../security/permission-model.md) still govern every call.

Artifact and catalog digest pins are checked before parsing. Files must pass bounded content validation, path and case-collision checks, reference checks and the SDK schema. Archives contain only regular files, with no lifecycle scripts. Installed directories are owner-only, command files are 0700 and other files are 0600, following the [retention policy](../security/privacy-and-retention.md). Extracted content is verified before committing state. Reverification reconstructs the canonical artifact digest so rewritten file metadata cannot silently preserve a different content identity.

Layout validation permits up to 256 regular files at the SDK's eight-segment path limit. One shared 2,048-entry budget covers files and directory prefixes in content validation and filesystem enumeration. Traversal also counts empty directories and encountered hidden names, bounding even directories that produce no artifact members. Empty directories and skipped hidden metadata are not retained in artifacts. A supported deep layout must validate, pack, pass artifact inspection and install under the same policy.

Disable, revoke, update and remove abort active handles before persisting a narrower state. Integrity failure also withdraws them. The host must honor the signal. Snapshots are synchronous and read no files. Content checks happen on open, refresh, enable, approve and verify. The host must explicitly refresh after changes from another process. There is no watcher and no claim of immediate cross-process revocation.

One exclusive lock serializes cooperative store writers. An existing lock returns `busy`, including after a crash. Remove a stale lock only after stopping all store users and preventing restart. There is no automatic takeover race. Recovery removes unreferenced versions and staging leftovers under the lock. A preparation failure keeps the prior version usable. Ambiguous writes are reconciled by reading state, and unreadable state withdraws active access. Readback proves visible state, not power-loss durability after a flush error.

Path-based filesystem checks cannot contain a malicious process with the same user identity. The host must run under a trusted account, reverify before launch and apply the existing OS restrictions. A digest pin establishes content identity, not publisher trust.

## Verification

The scoped `check` and `typecheck` scripts for modules and SDK, plus an offline frozen install, validate the package integration. The lockfile adds only the module importer and uses existing dependencies. No repository tests were added. Permanent nonvisual coverage is deferred to the integrated test phase.

The synthetic journey uses a disposable author directory, local artifact and pinned catalog, and a separate private installation. No command file is executed and no account, provider, device or network is used.

| Journey | Expected and observed | Status |
| --- | --- | --- |
| Scaffold, validate, deterministic pack, pinned catalog search and resolution, install, enable, exact capability approval, verify and reopen | Disabled installation with no approval, skills after enable, only the approved tool exposed, exact identity and approval after reopen | PASS, synthetic |
| Wrong pin, malformed or oversized artifact, traversal, duplicate and case-colliding paths, links, unsupported versions and unknown capability | Fixed refusal codes, no partial activation and no changed unrelated file | PASS, synthetic |
| Wrong update pin, incompatible engine and failed extraction | Previous state and active handle remain usable; staging is cleaned | PASS, synthetic |
| Two writers, an existing lock, exposed modes, corrupt state and a substituted package-directory link | Serialized success or `busy`; fail closed on unsafe storage; unrelated sentinel preserved | PASS, synthetic |
| Update, revoke, disable, rollback and remove | Active handles abort before the state write; updates and rollback clear approvals; removal reopens empty | PASS, synthetic |
| File mutation and rewritten per-file digest metadata | Installed verification rejects content that no longer reconstructs the pinned artifact | PASS, synthetic |
| Deep layouts with 77 and 256 files, a 257-file layout, paths beyond eight segments and directory-entry exhaustion | Supported layouts pass source validation, packing, pinned artifact inspection and installed verification; excessive or unsafe layouts are refused without active access | PASS, synthetic |
| Locate installed executable after deleting the author directory | Same pinned command bytes and 0700 mode inside the private installation | PASS, synthetic |
| Real process launch, cross-user ownership attack, power loss, maximum-bound profiling and audible delivery | Separate host, platform or stress evidence required | NOT VERIFIED |

To reproduce the smallest author-to-store journey, build the package and run this from `packages/modules` with a disposable Linux temporary directory:

```sh
pnpm run build
node --input-type=module <<'JS'
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { scaffoldModule, packModule, ModuleStore } from '@jarvis/modules';
const root = await mkdtemp('/tmp/jarvis-module-');
const unwrap = result => {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};
try {
  unwrap(await scaffoldModule(join(root, 'author'), {
    id: 'example.practice', name: 'Practice', summary: 'Synthetic skill module.'
  }));
  const artifact = unwrap(await packModule(join(root, 'author'), join(root, 'practice.jmod')));
  const store = unwrap(await ModuleStore.open(join(root, 'installed')));
  console.log(unwrap(await store.install({
    module: artifact.module, version: artifact.version, sha256: artifact.sha256,
    artifactFile: artifact.file, source: { kind: 'local' }
  })).status); // disabled
  unwrap(await store.enable(artifact.module));
  console.log(store.snapshot().modules.length); // 1, skill only
  unwrap(await store.remove(artifact.module));
} finally {
  await rm(root, { recursive: true, force: true });
}
JS
```

This establishes local library behavior only. The [M7, M8 and M11 release gates](../DEFINITION_OF_DONE.md) still need their host, tutor and distribution evidence.

## Extension point

The owner terminal composes `loadCatalog`, `resolveCatalogInstall` and `ModuleStore`. Timer supplies a declared executable and capability; English Coach can begin with a skill-only manifest. Both use the same artifact contract. A new artifact format requires coordinated authoring and store changes. A second manifest schema, automatic download, runtime grant or engine-specific module path would violate this design.
