import {
  hasControlCharacters,
  isSafeModulePath,
  MANIFEST_MAX_BYTES,
  type ModuleManifest,
  parseModuleManifestJson,
} from "@jarvis/sdk";

import { sha256Hex } from "./files.js";
import { failure, type Result, success } from "./result.js";

/** Entry manifest at the root of every module. */
export const MANIFEST_FILE = "jarvis.module.json";

/**
 * Bounds on one module's content, shared by developer packing, artifacts and the installed
 * copy so all three accept exactly the same modules.
 */
export const MODULE_LIMITS = {
  maxFiles: 256,
  /** Files plus directory prefixes, also the filesystem enumeration budget. */
  maxEntries: 2048,
  maxFileBytes: 4 * 1024 * 1024,
  maxUnpackedBytes: 8 * 1024 * 1024,
  /** One skill's Markdown, in UTF-8 bytes. */
  maxSkillBytes: 32 * 1024,
  /** All skills of one module together, in UTF-8 bytes. */
  maxSkillBytesPerModule: 64 * 1024,
} as const;

/** One file of a module before validation. */
export interface ModuleMember {
  readonly path: string;
  readonly executable: boolean;
  readonly bytes: Uint8Array;
}

/** One validated file of a module, as recorded in artifacts and the install state. */
export interface ModuleFile {
  readonly path: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the file's bytes. */
  readonly sha256: string;
  readonly executable: boolean;
}

/**
 * A module whose every file and reference passed validation. `skills` maps skill ids to their
 * Markdown text. Skill text is untrusted module-written instruction, never a permission.
 */
export interface ModuleContent {
  readonly manifest: ModuleManifest;
  readonly files: readonly ModuleFile[];
  readonly skills: ReadonlyMap<string, string>;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Validate a complete set of module files. Members must be in strictly ascending path order.
 * Refuses unsafe, duplicate or colliding paths (including names that differ only in case and
 * a file that is also a directory prefix), oversized content, a missing or invalid manifest,
 * any reference without its file, skill text that is not bounded UTF-8 Markdown, a stdio
 * command that is not marked executable and any executable file the manifest does not name as
 * a command.
 */
export function checkModuleContent(members: readonly ModuleMember[]): Result<ModuleContent> {
  const layout = checkLayout(members);
  if (!layout.ok) {
    return layout;
  }
  const byPath = layout.value;

  const manifestMember = byPath.get(MANIFEST_FILE);
  if (manifestMember === undefined) {
    return failure("missing_reference", { path: MANIFEST_FILE });
  }
  if (manifestMember.executable) {
    return failure("unexpected_executable", { path: MANIFEST_FILE });
  }
  if (manifestMember.bytes.length > MANIFEST_MAX_BYTES) {
    return failure("too_large", { path: MANIFEST_FILE });
  }
  const manifestText = decodeUtf8(manifestMember.bytes);
  if (manifestText === null) {
    return failure("invalid_utf8", { path: MANIFEST_FILE });
  }
  const parsed = parseModuleManifestJson(manifestText);
  if (!parsed.ok) {
    return failure("invalid_manifest", { path: MANIFEST_FILE, issues: parsed.issues });
  }
  const manifest = parsed.value;

  const skills = new Map<string, string>();
  let skillBytes = 0;
  for (const skill of manifest.skills) {
    const member = byPath.get(skill.path);
    if (member === undefined) {
      return failure("missing_reference", { path: skill.path });
    }
    if (member.executable) {
      return failure("unexpected_executable", { path: skill.path });
    }
    if (member.bytes.length > MODULE_LIMITS.maxSkillBytes) {
      return failure("too_large", { path: skill.path });
    }
    skillBytes += member.bytes.length;
    if (skillBytes > MODULE_LIMITS.maxSkillBytesPerModule) {
      return failure("too_large", { path: skill.path });
    }
    const text = decodeUtf8(member.bytes);
    if (text === null) {
      return failure("invalid_utf8", { path: skill.path });
    }
    if (!isSafeMarkdown(text)) {
      return failure("unsafe_text", { path: skill.path });
    }
    skills.set(skill.id, text);
  }

  const commands = new Set<string>();
  for (const server of manifest.mcpServers) {
    if (server.transport.type === "stdio") {
      commands.add(server.transport.command);
    }
  }
  for (const command of commands) {
    const member = byPath.get(command);
    if (member === undefined) {
      return failure("missing_reference", { path: command });
    }
    if (!member.executable) {
      return failure("missing_executable", { path: command });
    }
  }
  for (const member of members) {
    if (member.executable && !commands.has(member.path)) {
      return failure("unexpected_executable", { path: member.path });
    }
  }

  const files = members.map((member) => ({
    path: member.path,
    size: member.bytes.length,
    sha256: sha256Hex(member.bytes),
    executable: member.executable,
  }));
  return success({ manifest, files, skills });
}

function checkLayout(members: readonly ModuleMember[]): Result<ReadonlyMap<string, ModuleMember>> {
  if (members.length > MODULE_LIMITS.maxFiles) {
    return failure("too_many_files");
  }
  const byPath = new Map<string, ModuleMember>();
  const folded = new Set<string>();
  const directories = new Map<string, string>();
  let total = 0;
  let previous: string | null = null;
  for (const member of members) {
    if (!isSafeModulePath(member.path)) {
      return failure("unsafe_path");
    }
    if (previous !== null && member.path <= previous) {
      return failure(member.path === previous ? "duplicate_path" : "invalid_artifact", { path: member.path });
    }
    previous = member.path;
    const key = member.path.toLowerCase();
    if (folded.has(key)) {
      return failure("colliding_path", { path: member.path });
    }
    folded.add(key);
    if (member.bytes.length > MODULE_LIMITS.maxFileBytes) {
      return failure("too_large", { path: member.path });
    }
    total += member.bytes.length;
    if (total > MODULE_LIMITS.maxUnpackedBytes) {
      return failure("too_large", { path: member.path });
    }
    byPath.set(member.path, member);
  }
  // A file may not also be a directory on another member's path.
  for (const path of byPath.keys()) {
    let slash = path.indexOf("/");
    while (slash !== -1) {
      const directory = path.slice(0, slash);
      const key = directory.toLowerCase();
      const spelling = directories.get(key);
      if (folded.has(key) || (spelling !== undefined && spelling !== directory)) {
        return failure("colliding_path", { path });
      }
      directories.set(key, directory);
      if (members.length + directories.size > MODULE_LIMITS.maxEntries) {
        return failure("too_many_files");
      }
      slash = path.indexOf("/", slash + 1);
    }
  }
  return success(byPath);
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Markdown may use tabs and line breaks; every other control or bidi override is refused. */
function isSafeMarkdown(text: string): boolean {
  return text.split(/\r?\n/).every((line) => !hasControlCharacters(line.replaceAll("\t", " ")));
}
