import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { digest, fileDigest, format, inventory, requireLinux, verifyBundle } from "./bundle.mjs";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const packaging = path.dirname(fileURLToPath(import.meta.url));
const omitted = new Set(["node_modules", ".git", "test", "tests", "__tests__", "examples", "example", "docs", "bench", "benchmark", "scripts", "coverage"]);
const runtimeFile = /\.(?:[cm]?js|json|wasm|node|bin|data|proto)$/iu;
const noticeFile = /^(?:licen[cs]e|copying|notice|authors|readme|third.party.licen[cs]e)/iu;
const permissiveLicenses = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD"]);

function resolveDependency(from, name) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(name)) throw new Error("Invalid dependency name.");
  let directory = from;
  for (;;) {
    const candidate = path.join(directory, "node_modules", name);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

// Incremental builds can trust modified outputs. Recompile the CLI graph and
// exclude artifacts left in dist by deleted or renamed workspace sources.
function compileWorkspace() {
  const emitted = new Set();
  const host = ts.createSolutionBuilderHost();
  const write = host.writeFile;
  host.writeFile = (file, ...args) => {
    write(file, ...args);
    emitted.add(path.resolve(file));
  };
  const builder = ts.createSolutionBuilder(host, [path.join(root, "apps/cli")], { force: true });
  if (builder.build() !== ts.ExitStatus.Success) throw new Error("CLI compilation failed.");
  return emitted;
}

async function copyPackage(source, destination, workspaceOutputs) {
  async function walk(from, to, depth = 0) {
    await mkdir(to, { recursive: true, mode: 0o700 });
    await chmod(to, 0o700);
    for (const entry of (await readdir(from, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      if (omitted.has(entry.name) || entry.name.startsWith(".") || /^(?:test|example)[.-]/iu.test(entry.name)) continue;
      if (workspaceOutputs && depth === 0 && entry.name !== "dist" && entry.name !== "package.json" && !noticeFile.test(entry.name)) continue;
      const sourceFile = path.join(from, entry.name);
      const targetFile = path.join(to, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Package contains a symlink: ${sourceFile}`);
      if (entry.isDirectory()) await walk(sourceFile, targetFile, depth + 1);
      else if (entry.isFile() && (runtimeFile.test(entry.name) || noticeFile.test(entry.name))) {
        if (workspaceOutputs && depth > 0 && !workspaceOutputs.has(sourceFile)) continue;
        if ((await stat(sourceFile)).nlink !== 1) throw new Error("Use a copied dependency installation, without hardlinks.");
        await copyFile(sourceFile, targetFile);
        await chmod(targetFile, 0o600);
      } else if (!entry.isFile()) throw new Error("Unsupported package file.");
    }
  }
  await walk(source, destination);
}

async function build(output) {
  requireLinux();
  process.umask(0o077);
  if (process.version !== "v22.22.3") throw new Error("Build with the approved local Node 22.22.3 runtime.");
  const emitted = compileWorkspace();
  await mkdir(output, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(path.join(output, ".jarvis-build-"));
  const bundle = path.join(temporary, "jarvis");
  try {
    await mkdir(path.join(bundle, "runtime"), { recursive: true });
    const runtime = await realpath(process.execPath);
    await copyFile(runtime, path.join(bundle, "runtime/node"));
    await chmod(path.join(bundle, "runtime/node"), 0o700);
    await copyFile(path.join(path.dirname(runtime), "../LICENSE"), path.join(bundle, "runtime/LICENSE"));
    await chmod(path.join(bundle, "runtime/LICENSE"), 0o600);
    await copyFile(path.join(root, "LICENSE"), path.join(bundle, "LICENSE"));
    await chmod(path.join(bundle, "LICENSE"), 0o600);
    for (const file of ["bundle.mjs", "manage.mjs", "install.sh"]) {
      await copyFile(path.join(packaging, file), path.join(bundle, file));
      await chmod(path.join(bundle, file), file === "install.sh" ? 0o700 : 0o600);
    }
    const packages = new Map();
    const notices = [];
    async function addPackage(source) {
      source = await realpath(source);
      if (packages.has(source)) return packages.get(source);
      const manifest = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
      if (typeof manifest.name !== "string" || typeof manifest.version !== "string") throw new Error("Invalid package metadata.");
      const workspace = source.startsWith(`${root}/packages/`) || source.startsWith(`${root}/apps/`);
      const relative = workspace ? `app/${path.relative(root, source)}` : `app/node_modules/.store/${String(packages.size).padStart(4, "0")}`;
      packages.set(source, relative);
      const target = path.join(bundle, relative);
      await copyPackage(source, target, workspace ? emitted : undefined);
      if (workspace) {
        await copyFile(path.join(root, "LICENSE"), path.join(target, "LICENSE"));
        await chmod(path.join(target, "LICENSE"), 0o600);
      }
      const licenseFiles = (await readdir(target)).filter((name) => /(?:licen[cs]e|copying|notice)/iu.test(name));
      const primaryLicenseFiles = licenseFiles.filter((name) => /^(?:licen[cs]e|copying)(?:[._-]|$)/iu.test(name));
      const license = typeof manifest.license === "string" ? manifest.license : null;
      notices.push({ name: manifest.name, version: manifest.version, license, path: relative, licenseFiles, primaryLicenseFiles,
        reviewRequired: !permissiveLicenses.has(license) || primaryLicenseFiles.length === 0 });
      const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
      for (const name of Object.keys(dependencies).sort()) {
        const dependency = resolveDependency(source, name);
        if (dependency === undefined) {
          if (Object.hasOwn(manifest.optionalDependencies ?? {}, name) || manifest.peerDependenciesMeta?.[name]?.optional === true) {
            notices.push({ name, requiredBy: manifest.name, omittedOptional: true, reviewRequired: true });
            continue;
          }
          throw new Error(`Missing production dependency ${name} required by ${manifest.name}.`);
        }
        const resolved = await addPackage(dependency);
        const link = path.join(target, "node_modules", name);
        await mkdir(path.dirname(link), { recursive: true });
        await symlink(path.relative(path.dirname(link), path.join(bundle, resolved)), link);
      }
      return relative;
    }
    const cli = await addPackage(path.join(root, "apps/cli"));
    const cliManifest = JSON.parse(await readFile(path.join(root, "apps/cli/package.json"), "utf8"));
    const entry = path.posix.join(cli, cliManifest.bin.jarvis);
    const noticesDocument = { packages: notices, warning: "Inventory is not legal clearance. Resolve missing license texts and source obligations before distribution. Node's combined license is runtime/LICENSE. Wake model weights and OS packages are not included." };
    await writeFile(path.join(bundle, "THIRD_PARTY_NOTICES.json"), `${JSON.stringify(noticesDocument, null, 2)}\n`);
    const content = { format, platform: "linux-x64", version: cliManifest.version, nodeVersion: process.versions.node,
      entry, distributionReviewRequired: notices.some((notice) => notice.reviewRequired), entries: await inventory(bundle) };
    const id = `${content.version}-${digest(JSON.stringify(content)).slice(0, 16)}`;
    await writeFile(path.join(bundle, "bundle.json"), `${JSON.stringify({ id, ...content }, null, 2)}\n`);
    await verifyBundle(bundle);
    const filename = `jarvis-${id}-linux-x64.tar.gz`;
    const archive = path.join(output, filename);
    if (existsSync(archive) || existsSync(`${archive}.sha256`)) throw new Error("Release output already exists. Use an empty output directory.");
    const stagedArchive = path.join(temporary, filename);
    execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-czf", stagedArchive, "-C", temporary, "jarvis"], { stdio: "inherit" });
    await copyFile(stagedArchive, archive, constants.COPYFILE_EXCL);
    await writeFile(`${archive}.sha256`, `${await fileDigest(archive)}  ${filename}\n`, { flag: "wx" });
    console.log(JSON.stringify({ archive, id, bytes: (await stat(archive)).size, packages: packages.size,
      sha256: await fileDigest(archive), distributionReviewRequired: content.distributionReviewRequired,
      licenseReview: notices.filter((notice) => notice.reviewRequired) }, null, 2));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

try {
  if (process.argv.length !== 3) throw new Error("Usage: node packaging/linux/build.mjs OUTPUT_DIRECTORY");
  await build(path.resolve(process.argv[2]));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Linux build failed.");
  process.exitCode = 1;
}
