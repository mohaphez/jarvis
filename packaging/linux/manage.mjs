import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inside, requireLinux, verifyBundle } from "./bundle.mjs";

const bundle = path.dirname(fileURLToPath(import.meta.url));
const marker = "Jarvis user installation, format 1\n";
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?-[a-f0-9]{16}$/u;
const help = `Jarvis local installation manager

From an extracted, trusted bundle:
  sh install.sh [--prefix /absolute/user/prefix]

After installation:
  jarvis-install status
  jarvis-install update /absolute/path/to/verified/extracted/jarvis
  jarvis-install rollback
  jarvis-install uninstall

Default prefix: $HOME/.local. Updates are local only. Profiles and credentials are preserved.
Stop Jarvis before changing versions. No network, sudo, or shell startup changes are used.`;

async function optionalStat(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

async function safeDirectories(directory) {
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await optionalStat(current);
    if (stat !== undefined && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error("Installation paths must contain real directories, without symlinks.");
    }
  }
}

function installation(prefix) {
  if (!path.isAbsolute(prefix) || /[\x00-\x1f\x7f]/u.test(prefix) || path.normalize(prefix) !== prefix || prefix === "/") {
    throw new Error("Use a normalized absolute user prefix without control characters.");
  }
  const root = path.join(prefix, "share/jarvis");
  return { prefix, root, versions: path.join(root, "versions"), selection: path.join(root, "selection"),
    launchers: [path.join(prefix, "bin/jarvis"), path.join(prefix, "bin/jarvis-install")],
    lock: path.join(prefix, "share/.jarvis-install.lock") };
}

function installedLocation() {
  if (path.basename(path.dirname(bundle)) !== "versions" || path.basename(path.dirname(path.dirname(bundle))) !== "jarvis" ||
      !versionPattern.test(path.basename(bundle))) throw new Error("Run this command through an installed jarvis-install launcher.");
  const location = installation(path.resolve(bundle, "../../../.."));
  if (path.dirname(bundle) !== location.versions) throw new Error("Invalid installation location.");
  return location;
}

function launcher(location, command) {
  const quotedRoot = `'${location.root.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\nset -eu\nroot=${quotedRoot}\nIFS= read -r version < "$root/selection"\ncase "$version" in ''|*[!a-zA-Z0-9._-]*) echo 'Invalid Jarvis version selection.' >&2; exit 1;; esac\nrelease="$root/versions/$version"\nexec "$release/runtime/node" "$release/manage.mjs" ${command} "$@"\n`;
}

async function checkLaunchers(location) {
  for (const [index, file] of location.launchers.entries()) {
    const stat = await optionalStat(file);
    if (stat !== undefined && (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        await readFile(file, "utf8") !== launcher(location, index === 0 ? "launch" : "manage"))) {
      throw new Error("An unmanaged launcher already exists. Move it yourself before installing.");
    }
  }
}

async function readSelection(location) {
  const stat = await optionalStat(location.selection);
  if (stat === undefined) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe version selection.");
  const text = await readFile(location.selection, "utf8");
  const [active, previous, end] = text.split("\n");
  if (!versionPattern.test(active) || (previous !== "" && !versionPattern.test(previous)) || end !== "" ||
      text !== `${active}\n${previous}\n`) throw new Error("Invalid version selection.");
  for (const id of [active, previous].filter(Boolean)) {
    const manifest = await verifyBundle(path.join(location.versions, id));
    if (manifest.id !== id) throw new Error("Installed version identity does not match.");
  }
  return { active, previous };
}

async function validateLocation(location) {
  await safeDirectories(location.prefix);
  await safeDirectories(path.join(location.prefix, "bin"));
  await safeDirectories(path.join(location.prefix, "share"));
  const prefixStat = await optionalStat(location.prefix);
  if (prefixStat !== undefined && (prefixStat.uid !== process.getuid() || (prefixStat.mode & 0o022) !== 0)) {
    throw new Error("The user prefix must be owned by you and not writable by other users.");
  }
  for (const directory of [path.join(location.prefix, "bin"), path.join(location.prefix, "share")]) {
    const stat = await optionalStat(directory);
    if (stat !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) {
      throw new Error("Installation bin and share directories must be owned by you and not writable by other users.");
    }
  }
  await checkLaunchers(location);
  const rootStat = await optionalStat(location.root);
  if (rootStat === undefined) {
    if (await optionalStat(location.launchers[0]) || await optionalStat(location.launchers[1])) {
      throw new Error("Launchers exist without their managed installation. Inspect them before continuing.");
    }
    return false;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== process.getuid() || (rootStat.mode & 0o077) !== 0) {
    throw new Error("Unsafe installation directory.");
  }
  const ownership = path.join(location.root, "ownership");
  const ownershipStat = await optionalStat(ownership);
  if (!ownershipStat?.isFile() || ownershipStat.isSymbolicLink() || await readFile(ownership, "utf8") !== marker) {
    throw new Error("Refusing an unmanaged installation directory.");
  }
  for (const entry of await readdir(location.root)) {
    if (!["ownership", "versions", "selection"].includes(entry)) throw new Error("Unknown files in installation directory. Preserve and inspect them first.");
  }
  const versionsStat = await lstat(location.versions);
  if (!versionsStat.isDirectory() || versionsStat.isSymbolicLink()) throw new Error("Unsafe versions directory.");
  for (const id of await readdir(location.versions)) {
    if (!versionPattern.test(id)) throw new Error("Unknown or unfinished version directory. Inspect it before continuing.");
    if ((await verifyBundle(path.join(location.versions, id))).id !== id) throw new Error("Installed version identity does not match.");
  }
  await readSelection(location);
  return true;
}

async function select(location, active, previous) {
  const temporary = path.join(location.root, `.selection-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(`${active}\n${previous}\n`); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, location.selection);
  } finally { await rm(temporary, { force: true }); }
}

async function withLock(location, operation) {
  await safeDirectories(path.join(location.prefix, "share"));
  await mkdir(path.join(location.prefix, "share"), { recursive: true, mode: 0o700 });
  let lock;
  try { lock = await open(location.lock, "wx", 0o600); }
  catch (error) { if (error.code === "EEXIST") throw new Error("Another installation operation holds the lock. See the recovery instructions."); throw error; }
  try { await lock.writeFile(`${process.pid}\n`); return await operation(); }
  finally { await lock.close(); await unlink(location.lock); }
}

async function install(location, source) {
  if (!path.isAbsolute(source)) throw new Error("Supply the absolute path to the trusted extracted bundle.");
  const manifest = await verifyBundle(source);
  if (inside(location.root, source) || source === location.root || inside(source, location.root)) {
    throw new Error("The supplied bundle and installation must be separate directories.");
  }
  await validateLocation(location);
  await withLock(location, async () => {
    const existing = await validateLocation(location);
    const selected = existing ? await readSelection(location) : undefined;
    let staging;
    let addedVersion;
    const addedLaunchers = [];
    let activated = false;
    try {
      if (!existing) {
        await mkdir(location.root, { mode: 0o700 });
        await writeFile(path.join(location.root, "ownership"), marker, { flag: "wx", mode: 0o600 });
        await mkdir(location.versions, { mode: 0o700 });
      }
      const destination = path.join(location.versions, manifest.id);
      if (!await optionalStat(destination)) {
        staging = await mkdtemp(path.join(location.versions, ".stage-"));
        const stagedBundle = path.join(staging, "bundle");
        await cp(source, stagedBundle, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
        if ((await verifyBundle(stagedBundle)).id !== manifest.id) throw new Error("Bundle changed during staging.");
        await rename(stagedBundle, destination);
        addedVersion = destination;
      }
      await mkdir(path.join(location.prefix, "bin"), { recursive: true, mode: 0o700 });
      for (const [index, file] of location.launchers.entries()) {
        if (!await optionalStat(file)) {
          await writeFile(file, launcher(location, index === 0 ? "launch" : "manage"), { flag: "wx", mode: 0o755 });
          addedLaunchers.push(file);
          await chmod(file, 0o755);
        }
      }
      await select(location, manifest.id, selected?.active === manifest.id ? selected.previous : selected?.active ?? "");
      activated = true;
      console.log(`Jarvis ${manifest.id} selected. Launch ${location.launchers[0]}.`);
      if (manifest.distributionReviewRequired) console.log("This build has license review items. Read THIRD_PARTY_NOTICES.json before distributing it.");
    } finally {
      if (staging !== undefined) await rm(staging, { recursive: true, force: true });
      if (!activated) {
        for (const file of addedLaunchers) await unlink(file);
        if (addedVersion !== undefined) await rm(addedVersion, { recursive: true });
        if (!existing) await rm(location.root, { recursive: true });
      }
    }
  });
}

async function manage(args) {
  if (args.length === 0 || (args.length === 1 && ["help", "--help", "-h"].includes(args[0]))) {
    console.log(help);
    return;
  }
  const location = installedLocation();
  const [command, ...values] = args;
  if (command === "update" && values.length === 1) {
    await install(location, values[0]);
    return;
  }
  if (!["status", "rollback", "uninstall"].includes(command) || values.length !== 0) throw new Error(help);
  if (!await validateLocation(location)) throw new Error("Jarvis is not installed here.");
  if (command === "status") {
    console.log(JSON.stringify({ prefix: location.prefix, ...await readSelection(location), node: process.version }, null, 2));
    return;
  }
  await withLock(location, async () => {
    await validateLocation(location);
    const selected = await readSelection(location);
    if (command === "rollback") {
      if (!selected?.previous) throw new Error("No previous version is available.");
      await select(location, selected.previous, selected.active);
      console.log(`Jarvis ${selected.previous} selected. Profiles were preserved.`);
    } else {
      for (const file of location.launchers) if (await optionalStat(file)) await unlink(file);
      await rm(location.root, { recursive: true });
      console.log("Jarvis installation removed. Profiles, vaults, credentials and unrelated files were preserved.");
    }
  });
}

try {
  requireLinux();
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command === "launch") {
    installedLocation();
    const manifest = JSON.parse(await readFile(path.join(bundle, "bundle.json"), "utf8"));
    if (!inside(bundle, path.resolve(bundle, manifest.entry)) || manifest.id !== path.basename(bundle)) throw new Error("Invalid installed entry point.");
    process.argv = [process.execPath, path.join(bundle, manifest.entry), ...args];
    await import(pathToFileURL(process.argv[1]).href);
  } else if (command === "install") {
    if (args.length === 1 && ["--help", "help", "-h"].includes(args[0])) console.log(help);
    else {
      if (args.length !== 0 && (args.length !== 2 || args[0] !== "--prefix")) throw new Error(help);
      if (args.length === 0 && !path.isAbsolute(process.env.HOME ?? "")) throw new Error("HOME must be an absolute private user directory.");
      await install(installation(args[1] ?? path.join(process.env.HOME, ".local")), bundle);
    }
  } else if (command === "manage") await manage(args);
  else throw new Error(help);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local installation failed.");
  process.exitCode = 1;
}
