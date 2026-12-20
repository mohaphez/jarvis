# Linux installation

## Status and scope

M11 local candidate packaging, checked 19 December 2026. A Linux x64 user can build a versioned archive from the terminal client source, install without system Node or pnpm, update from a verified local bundle, roll back and uninstall while preserving the profile. The installer includes the CLI module host. Module packages, wake models and voices are separate. No remote updater or public release is available. Unresolved dependency notices block redistribution clearance.

## Entry points and ownership

- [Build command](../../packaging/linux/build.mjs) reads the CLI's authoritative `package.json` version, binary entry and resolved production dependency graph. It forces a TypeScript build of the CLI project graph and tracks emitted files so edits or obsolete files in workspace build directories cannot survive a rebuild. Each resolved package version gets its own internal directory and dependency links.
- [Bundle contract](../../packaging/linux/bundle.mjs) owns content inventory, identity and verification. Both build and [installation management](../../packaging/linux/manage.mjs) use it.
- [Installer](../../packaging/linux/install.sh) invokes the bundled Node runtime. Installed `jarvis` forwards CLI arguments; `jarvis-install` owns `status`, `update ABSOLUTE_EXTRACTED_BUNDLE`, `rollback` and `uninstall`. [User instructions](../linux-installation.md) cover build, integrity verification, PATH and host dependencies.

## Invariants and decisions

All lifecycle mutations serialize through one exclusive installation lock. A complete staged bundle is verified before an atomic selection change; reinstallation and upgrade share one path. Active and previous content IDs live in the same selection file. Failure before selection preserves the old version. No untrusted source tree, external link, source map, development tool or user profile enters the archive. Required child JavaScript and WASM assets remain in the production graph.

Install and uninstall reject unmanaged launchers, unsafe path components and unexpected or modified managed files. They use no network, sudo, account or device. Application permissions follow the [permission model](../security/permission-model.md); retained data follows the [retention policy](../security/privacy-and-retention.md). Installer commands never approve provider or microphone access and never remove profile data. A checksum is not a signature. Only run a trusted bundle.

The distribution inventory flags missing primary license files for `werift`, `onnxruntime-web`, `onnxruntime-common` and `guid-typescript`, plus MPL review for `mediabunny`. Werift's libwebrtc notices and Node's combined license are included. Obtain the missing texts and resolve source obligations before distribution. Model weights and host OS dependencies are separate.

## Verification

On 20 December 2026 the [installation guide](../linux-installation.md) was exercised
with a disposable default prefix. The prior candidate installed, updated, rolled
back and switched forward again. The installed CLI packed and inspected all three
module sources byte-for-byte against the reviewed artifacts. Uninstall preserved
a profile marker and the separate packages. The current build has 43 production
packages and five unresolved notice reviews. Clean-target compatibility remains
unverified. See [release notes](../release-notes.md).

Reproduce the journey in an ordinary disposable Linux x64 home with spaces, using the [documented commands](../linux-installation.md). Build the actual CLI, verify and extract the archive, install, run `jarvis help` from outside the checkout with a minimal PATH, reinstall, update to a distinct disposable bundle, roll back and uninstall. Keep an unrelated file and profile marker throughout. Check that corrupt bundles, unmanaged launchers, symlink targets and concurrent maintenance are refused without changing the active version. Import the packaged peer child without starting a connection, and load packaged wake runtime assets with synthetic invalid model data without a device.

PASS on the development Linux x64 host with Node 22.22.3 and 40 resolved production packages. The actual archive installed under a disposable home containing spaces and an apostrophe. Real CLI help ran outside the checkout with an empty PATH. Reinstall, a distinct synthetic build update, rollback, corrupt-bundle refusal, denied staging, held-lock refusal, unmanaged launcher/tree refusal, symlink refusal and uninstall all preserved the working selection or unrelated data as applicable. The complete journey took 27.8 seconds and its disposable home was removed. The peer child loaded under its filesystem permissions and exited on EOF before a connection. The wake worker rejected missing model data, and packaged ONNX WASM loaded and rejected invalid synthetic protobuf model bytes.

On 19 December 2026 a disposable checkout with a previously compiled CLI was used to verify fresh output. Modify an emitted JS file, add an unreferenced JS file under `apps/cli/dist`, then build and extract the archive. The build replaced the modified file and excluded the unreferenced file. All 185 packaged workspace JavaScript files matched the compiler output. This check covers packaging on the build host only.

[Release gates](../DEFINITION_OF_DONE.md#m11-release) remain pending independent review, clean-target testing, the final integrated checks, license clearance and user-authorized physical acceptance. A held-lock check proves refusal while locked, not crash recovery or a competing-process stress run. No successful software check establishes audible output or billing behavior.

## Extension point

New CLI dependencies enter the resolved graph without a packaging package list. New runtime file formats require review of `copyPackage` in the builder. Keep the bundle inventory format and installed management command contract compatible when the terminal menu calls them. A public release requires signed or otherwise authenticated distribution, verified target compatibility and completed notices; no network update mechanism is assumed.
