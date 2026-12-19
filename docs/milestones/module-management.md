# External module management

M7 and M8 support library and terminal manager, checked December 17, 2026 with synthetic local modules on Linux and Node 22.22.3. The engine can author, pin, install and manage external module content through `@jarvis/modules` and `jarvis modules`. Home and Settings expose the same English manager in every locale. Installing a module starts no process and grants no runtime permission. The [owner terminal](background-work.md#production-owner-timer) separately checks permission to run the reviewed Timer in the local sandbox. There is no marketplace.

## Hands-free verification

Checked 18 December 2026. In Installed modules choose the exact installation, then
Hands-free desktop verification. The [policy](../../apps/cli/src/modules/verification.ts)
binds overrides to the reviewed module ID and digest. An action setting overrides the
module setting, then the built-in default applies. See the [permission model](../security/permission-model.md).
The next owner process reads the choices. Register additional supported actions here
only when the owner can enforce them. Arbitrary installations cannot opt themselves in.

In a disposable terminal, set Timer verification on at module level and off for
`start_timer`. Both changes required confirmation. The action ran under a simulated
unverified desktop, a detected lock stopped it, and malformed preferences returned no
exception policy. Physical lock behavior remains unverified.

## Entry points and ownership

- [`@jarvis/modules`](../../packages/modules/README.md) documents the public interface, `.jmod` artifact, pinned local catalog, content limits and executable authoring contract.
- [`@jarvis/sdk` manifest](../../packages/sdk/src/manifest.ts) remains the sole manifest authority. It declares skills, MCP transports, requested capabilities, settings and limits.
- [`content.ts`](../../packages/modules/src/content.ts) applies one content rule to author directories, artifacts and installed bytes. [`artifact.ts`](../../packages/modules/src/artifact.ts) owns the canonical encoding. [`store.ts`](../../packages/modules/src/store.ts) owns private state, installation and active snapshots.
- The runtime host must resolve commands inside `ActiveModule.moduleDirectory`, stop users on its abort signal and obtain actual grants through the existing executor. This package never imports module code into the engine.
- [`modules/commands.ts`](../../apps/cli/src/modules/commands.ts) parses the terminal namespace and delegates authoring to the package. [`modules/actions.ts`](../../apps/cli/src/modules/actions.ts) owns the shared direct/menu confirmation and transition path. [`modules/menu.ts`](../../apps/cli/src/modules/menu.ts) reuses the Home/Settings key picker and wrapping. The full command syntax and authoring examples are in the [CLI guide](../typescript-cli.md#external-modules).
- [`moduleStorePath`](../../apps/cli/src/modules/store.ts) derives `modules` beside the current validated local profile file. Every CLI store use holds that profile's ownership lock, including opening, recovery, review and mutation. The owner terminal reuses this helper and checks runtime permissions and lock state. `doctor` stays read-only and does not inspect module storage.

## Invariants and decisions

### Guided starter configuration

[`offerStarterModules`](../../apps/cli/src/modules/starter.ts) accepts the caller's validated,
owned profile store path, an absolute staged directory and reviewed artifact pins. The owner
terminal calls it under the profile lease before voice startup. The installed Linux runtime
looks for `beta-2/<module>-<version>.jmod` under its installation prefix. The engine pins
Timer 0.3.0, English Coach 0.1.0 and the optional Text Stats 0.2.0 independently of any
catalog. Text Stats is optional: when an older sidecar directory contains only Timer and
English Coach, guided setup stays quiet about the missing optional package and continues to
work. No network lookup runs.

For a missing Timer, English Coach or staged Text Stats, it offers one English review with the
exact id, version, full digest and reviewed local capability disclosure. A fresh `2` installs
and enables that package. For Timer, that same reviewed choice approves only its declared
`timer` local capability. English Coach requests none. Text Stats requests `text-stats
[local]`, but guided setup does not approve it automatically: the review says so, and the
person must review and approve it deliberately with `jarvis modules status text-stats` before
typed or hands-free use. Enter skips. No module runs and no approval occurs without an explicit
choice. Existing installations, disabled modules and revoked capabilities remain untouched,
so repeating setup never renews a revoked grant. The prompt
distinguishes installation from [hands-free run authorization](../security/permission-model.md).
Provider and voice permissions remain separate.

The helper reuses the module manager's private-terminal confirmation and bounded artifact
reader, then rechecks the artifact pin, store directory identity and installed state before
each configuration step. A missing sidecar or noninteractive terminal does not open or
create a store. Fully configured installations produce no setup question. Existing versions,
disabled modules and revoked capabilities remain unchanged, with directions to inspect
status and use the module manager. Starter setup does not update versions. Partial failure
stops that module, reports that earlier steps may have completed and requires manual review;
the sequence is not an atomic transaction and is never automatically retried.

A disposable real-terminal journey with the supplied Timer, Coach 0.1.0 and Text Stats 0.1.0
artifacts verified one-choice configuration with exact disclosure, skipping, a quiet repeat,
preservation of a revoked Text Stats grant, and Timer+Coach-only sidecar directories with and
without the optional Text Stats artifact. Combined startup used the three-module staged
catalog with simulated desktop events; only-Text-Stats and only-Timer capability views were
checked separately, including live wake authorization refresh and lock/revocation changes so
one adapter cannot advertise another. Live speech, physical desktop observation and audio
remain unverified.

The lifecycle is absent, installed disabled, enabled, and removed. An incompatible or damaged installation is never active. Installation, update and rollback leave the module disabled with no approvals. Enabling exposes bounded untrusted skills. Approving a capability against the exact artifact digest exposes only that capability's declared tools. It does not authorize an invocation. [Permission rules](../security/permission-model.md) still govern every call.

Library artifact and catalog pin verification compares supplied digests before parsing. CLI file preview validates the bounded artifact and compares its measured digest with the supplied expected value before store access; installation rechecks the full pin. Files must pass bounded content validation, path and case-collision checks, reference checks and the SDK schema. Archives contain only regular files, with no lifecycle scripts. Installed directories are owner-only, command files are 0700 and other files are 0600, following the [retention policy](../security/privacy-and-retention.md). Extracted content is verified before committing state. Reverification reconstructs the canonical artifact digest so rewritten file metadata cannot silently preserve a different content identity.

The terminal shows the full measured catalog and artifact digests before exact-release
installation. The catalog need not be retyped: its parsed selection stays bound to its
measured bytes, and those bytes are checked again after confirmation. A changed artifact,
catalog or installed identity refuses. Independently supplied files require an expected
artifact SHA-256. Pins establish identity, not publisher authenticity. The manager never
claims an unverified source is trusted.

Mutations require live private terminal input and output and a fresh `2` after an immediately
written review of the exact effect, id, version, full digest and named capability when
applicable. The prompt expires after 30 seconds; blank, cancellation, queued input,
multi-key answers and bracketed paste cannot confirm. Terminals without bracketed-paste
reporting cannot distinguish a pasted single key from a typed one. Store changes are
configuration, not runtime grants. Enabling grants no capability, and approving a capability
grants no provider or tool consent. The interface states that execution support is unavailable.
Developer scaffold, validate, pack and inspect need neither a profile nor terminal input.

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
| Compiled CLI, Home and Settings, 40-column PTY under a non-English system locale | English catalog and exact Timer selection; install disabled, enable without approval, approve only timer, reopen status, revoke, disable and remove; arrows, numbers, contextual help, back and nested quit work | PASS, disposable local terminals |
| Direct authoring and pinned lifecycle | Scaffold, validate, pack and inspect without profile or TTY; no overwrite; update and rollback clear approvals and end disabled | PASS, synthetic CLI |
| Terminal refusal and stale identity | Blank, cancellation, timeout, pasted/queued/ambiguous confirmation, pipes, malformed options, stale grant, duplicate install, incompatible release, replaced artifact/catalog and unsafe metadata cause no unintended installation change | PASS, synthetic CLI |
| Unknown module commands with options | `jarvis modules constructor --query example` and other unrecognized commands return usage status 2. A pinned catalog query for Timer still returns one match. | PASS, compiled CLI |
| Profile ownership and storage | A second manager refuses while the first holds profile ownership; invalid profile, unavailable private runtime and corrupt store refuse without replacing the stored state | PASS, synthetic CLI |
| Empty and paginated local catalogs | Empty source gives a remedy; multiple pages retain number and back navigation; broken source does not prevent contextual help | PASS, disposable local terminals |
| Large valid capability display | A bounded manifest with 32 capabilities and 256 declared origins produces all 69,512 output bytes without dropping earlier entries from the terminal queue | PASS, synthetic CLI |
| Linux bundle without system Node or pnpm on the launched command's PATH | Supplied catalog inspected; Timer installed, enabled, approved and revoked through the installed command; uninstall preserves the store | PASS on build host only |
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

The example establishes local library behavior only. Terminal verification also uses real
compiled CLI processes in disposable PTYs and a separate supplied local catalog containing
Timer and English Coach. No repository tests were added. Permanent nonvisual coverage is
deferred to the integrated test phase. The [M7, M8 and M11 release gates](../DEFINITION_OF_DONE.md)
still need their host, tutor and physical distribution evidence.

## Extension point

The owner terminal composes `loadCatalog`, `resolveCatalogInstall` and `ModuleStore`. Timer supplies a declared executable and capability; English Coach supplies skill-only guidance. Both use the same external artifact contract, without copying their implementations into the engine. A new artifact format requires coordinated authoring and store changes. A second manifest schema, automatic download, runtime grant or engine-specific module path would violate this design.

## Local module service update (19 December 2026)

Timer 0.3.0 (artifact `f1eafd8d4eb320eb57e723ea99bd12b39fedf4cf026c34f154882e87ad7432b1`, seven `timer.*` actions) and Text Stats 0.2.0 (artifact `6fbdbf8967657670714b044ccc0ea82a54ba82d2639d56396e5c84ebac5967e7`, three `text_stats.*` actions) replace the earlier reviewed pins in the engine. The engine starter setup now stages those exact versions; the old 0.2.0/0.1.0 artifacts and catalogs remain valid rollback inputs. Update clears all approvals and leaves the module disabled; denial or enable-only never approves the new bytes; explicit reapproval is required. Text Stats remains installed/enabled without automatic capability approval. The host inventory checks the complete reviewed action set and aggregate fingerprint for each module. See [local module service](local-module-service.md) and run the portable update/rollback journey described there. Physical audio remains unverified.

### Guided Timer upgrade (19 December 2026)

Guided starter setup now recognises a previously approved active Timer 0.2.0 and offers one exact reviewed upgrade to the staged 0.3.0 artifact: full old/new digests, replacement/enable/fresh capability approval effects, copied Timer verification overrides (old rules retained for rollback), preserved settings and legacy job history, separate standalone state and a retained rollback artifact under the private profile `module-rollback` directory. Skipping keeps bytes unchanged; disabled or revoked Timer grants are never offered/auto-renewed; Text Stats remains optional and separately approved and is left unchanged without extra prompts; Coach is untouched. Text Stats capability disclosure now mentions its private bounded idempotency work directory rather than claiming no file access. Synthetic PTY evidence covered skip, accept-and-use, restart without re-prompt, override preservation, rollback artifact digest and disabled/revoked staying blocked.

The upgrade maps an explicit `start_timer` rule to `timer.start` on the new digest and retains the original rule for rollback. A failed preference save stops the upgrade before the current installation changes. Disposable profiles exercised an explicit verification requirement and a full settings file.

Module confirmation now displays the review after draining buffered input and enabling the
single-key receiver. Tap `2` once within 30 seconds. A disposable packaged terminal accepted
an immediate keypress and rejected both Enter and a bracketed paste of `2`. Skipping keeps
the old Timer installed but unavailable. Restarting offers the upgrade again while the old
version is active and approved and the reviewed replacement is staged.
