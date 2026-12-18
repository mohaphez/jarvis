import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export const format = 1;

export function requireLinux() {
  if (process.platform !== "linux" || process.arch !== "x64" || process.getuid?.() === 0) {
    throw new Error("Use an ordinary user on Linux x64.");
  }
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export async function fileDigest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

export async function inventory(root) {
  const entries = [];
  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const file = path.join(directory, name);
      const relative = path.relative(root, file);
      if (relative === "bundle.json") continue;
      if (/[\x00-\x1f\x7f]/u.test(relative)) throw new Error("Control character in bundle path.");
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) {
        const target = await readlink(file);
        const resolved = path.resolve(path.dirname(file), target);
        if (path.isAbsolute(target) || !inside(root, resolved) || await realpath(file) !== resolved) {
          throw new Error(`Unsafe bundle link: ${relative}`);
        }
        entries.push({ path: relative, type: "link", target });
      } else if (stat.isDirectory()) {
        entries.push({ path: relative, type: "directory" });
        await walk(file);
      } else if (stat.isFile() && stat.nlink === 1) {
        entries.push({ path: relative, type: "file", mode: stat.mode & 0o777, size: stat.size, sha256: await fileDigest(file) });
      } else {
        throw new Error(`Unsupported bundle entry: ${relative}`);
      }
    }
  }
  await walk(root);
  return entries;
}

export async function verifyBundle(root) {
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Bundle must be a real extracted directory.");
  const manifestPath = path.join(root, "bundle.json");
  if (!(await lstat(manifestPath)).isFile() || (await lstat(manifestPath)).isSymbolicLink()) {
    throw new Error("Invalid bundle manifest.");
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const { id, ...content } = manifest;
  if (manifest.format !== format || manifest.platform !== "linux-x64" || typeof manifest.version !== "string" ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u.test(manifest.version) ||
      manifest.nodeVersion !== "22.22.3" || typeof manifest.entry !== "string" ||
      !inside(root, path.resolve(root, manifest.entry)) || !Array.isArray(manifest.entries) ||
      id !== `${manifest.version}-${digest(JSON.stringify(content)).slice(0, 16)}`) {
    throw new Error("Unsupported or corrupt bundle manifest.");
  }
  if (JSON.stringify(await inventory(root)) !== JSON.stringify(manifest.entries)) {
    throw new Error("Bundle integrity check failed. Files, links, or permissions changed.");
  }
  for (const required of [manifest.entry, "runtime/node", "runtime/LICENSE", "LICENSE", "THIRD_PARTY_NOTICES.json", "manage.mjs", "bundle.mjs", "install.sh"]) {
    if (!manifest.entries.some((entry) => entry.path === required && entry.type === "file")) {
      throw new Error(`Missing release file: ${required}`);
    }
  }
  return manifest;
}
