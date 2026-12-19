# Install Jarvis on Linux

This installs the current terminal client and its Node runtime for one user. Linux x64 with glibc is the initial target. It needs no system Node, pnpm, source checkout, sudo or network after you obtain the bundle. This is a local candidate packaging path, not a published release or proof of working voice hardware. See the [feature record](milestones/linux-installation.md) and [current CLI capabilities](typescript-cli.md).

## Build a candidate

Use the approved local Node 22.22.3 distribution, including its original `LICENSE` alongside its `bin` directory. From a checkout with the locked dependencies, including the TypeScript compiler:

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts --package-import-method=copy
node packaging/linux/build.mjs /absolute/private/output
```

The build command downloads nothing and adds no dependencies. The preceding offline install requires a populated package store. Build as an ordinary user, using copied dependencies rather than store hardlinks. The builder reads the current CLI version and entry from `apps/cli/package.json`, follows the installed dependencies, optional dependencies and peers, and retains each resolved version separately. Later CLI workspace dependencies enter the same graph automatically. The builder recompiles the CLI and its workspace dependencies on every run. Only files emitted into workspace build directories by this compilation are eligible for packaging.

The output is `jarvis-VERSION-CONTENTID-linux-x64.tar.gz` and its `.sha256` file. The archive has one `jarvis` directory containing the real compiled CLI, production package graph, JavaScript child entries, WASM assets, Node executable, project license, combined Node license, package notice inventory, installer and content manifest. It retains workspace-relative layout because some existing compiled imports refer to sibling packages. It excludes workspace source, source maps, development dependencies, tests, examples, profiles and checkout links. Third-party JavaScript source required at runtime, such as `protobufjs/src`, remains included. Upstream production dependencies that contain only type metadata still have their package metadata and licenses recorded. Archive files use owner-only modes so extraction under a private umask preserves their manifest permissions.

The builder rejects missing required dependencies, package symlinks and unsafe bundle links. A missing optional dependency is recorded for review. Do not repair a build by enabling install scripts or downloading unreviewed binaries. Restore the locked offline store and rebuild instead.

Read `THIRD_PARTY_NOTICES.json` before distributing an artifact. `distributionReviewRequired: true` means unresolved license text, optional dependency or source obligations. The present installed graph lacks primary license files for `werift`, `onnxruntime-web`, `onnxruntime-common` and `guid-typescript`. Werift's bundled libwebrtc third-party notices are included separately. `mediabunny` is MPL-2.0 and requires a redistribution/source-obligation review. The inventory and Node's combined license do not replace that review. Wake model weights are excluded and have separate licensing.

## Verify and install

Obtain the archive and checksum through a trusted channel. A matching checksum detects corruption, not an attacker replacing both files. This path does not implement signatures or remote updates. Do not execute an untrusted installer, even to verify it.

In an empty directory you own, with the supplied filenames:

```sh
sha256sum -c jarvis-VERSION-CONTENTID-linux-x64.tar.gz.sha256
tar -xzf jarvis-VERSION-CONTENTID-linux-x64.tar.gz
sh jarvis/install.sh
"$HOME/.local/bin/jarvis" help
"$HOME/.local/bin/jarvis-install" status
```

The default prefix is `$HOME/.local`. An explicit alternative is `sh jarvis/install.sh --prefix /absolute/user/prefix`; its commands are `PREFIX/bin/jarvis` and `PREFIX/bin/jarvis-install`. Prefixes must be normalized absolute paths owned by you and not writable by others. Existing path components must be real directories, without symlinks. `bin` and `share` must also be owned by you and not writable by others. Spaces and apostrophes in paths work. Control characters do not.

The installer refuses an unrelated launcher or an unmanaged `PREFIX/share/jarvis` directory. Move a conflicting installation yourself after inspecting it. It never replaces one silently. It does not edit shell startup files. Use the full path, or add `PREFIX/bin` to PATH for your terminal session:

```sh
export PATH="$HOME/.local/bin:$PATH"
jarvis help
```

`jarvis` forwards every argument to the real CLI using the bundled runtime. All installation commands belong to the separate `jarvis-install` command. Neither command needs system Node or pnpm. The existing CLI continues to use its normal HOME/XDG profile locations. Installing does not select a provider or grant microphone, network or module permissions.

## Update and roll back

Stop Jarvis first. Verify and extract a trusted new local bundle into a separate directory, then run:

```sh
jarvis-install update /absolute/path/to/new/jarvis
jarvis-install status
jarvis help
jarvis-install rollback
jarvis-install status
```

Update accepts an extracted directory, not an archive, URL or version string. The same installer handles installation, reinstallation and updates. It verifies all installed versions and the supplied bundle, copies privately, verifies the staged copy and then atomically replaces the selection file. The content ID distinguishes builds with the same CLI version. An identical reinstall retains the previous rollback target. Rollback swaps the active and previous complete versions, so a second rollback reverses it. Older versions remain until uninstall. Keep disk space for the archive, extracted bundle, staging copy and retained versions.

The application profile, vault and keyring are outside the installation and are never migrated or deleted by these commands. Packaging rollback cannot reverse a future profile format migration. Compatibility must be reviewed before such a change ships. A running process is not switched in place; stop it before maintenance.

Mutations share `PREFIX/share/.jarvis-install.lock`. A concurrent operation fails rather than competing. A failed stage leaves the active selection intact. A crash or forced termination can leave a lock or `.stage-*` directory. Do not remove anything while an installation operation is running. After confirming that it has stopped, inspect the exact path and remove only that abandoned lock or staging directory. Never delete `versions`, `selection` or unrelated files as a recovery shortcut. Preserve evidence and seek maintainer help for an unknown file or corrupt installed version. Atomic selection does not promise recovery from disk failure or power loss.

## Uninstall

```sh
jarvis-install uninstall
```

This removes only the two matching launchers and the fully verified managed installation tree. Unknown or modified files cause a refusal before deletion. It leaves the prefix, its `bin` and `share` directories, unrelated files, settings, vaults, recordings owned by other software, and credentials alone. There is no profile-delete flag.

## Host requirements and limits

The bundled Node binary still needs the host's Linux x64 dynamic loader, glibc and runtime libraries. Alpine/musl, ARM, other operating systems and older glibc hosts are not supported by this candidate. Validate a clean target image before claiming compatibility; testing on the build host alone does not establish a minimum glibc version.

For voice, a logged-in desktop still needs `/usr/bin/pw-cat`, optional `/usr/bin/wpctl`, `/usr/bin/secret-tool`, Secret Service and the normal session environment. Missing packages must be installed through your distribution's package manager by the user. The installer does not install them or access a device or account. See [CLI requirements](typescript-cli.md#requirements) and [wake model setup](../packages/voice/README.md#wake-model-files). Without approved detector models, standby is unavailable; ordinary help and installation management still work. Provider entitlement, billing, microphone accuracy and audible delivery require separate consented physical acceptance.
