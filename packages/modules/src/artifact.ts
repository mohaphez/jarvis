import { basename, dirname } from "node:path";

import { validate, parseJsonText } from "@jarvis/sdk/validation";
import { z } from "zod";

import { checkModuleContent, type ModuleContent, MODULE_LIMITS, type ModuleMember } from "./content.js";
import { isNormalizedAbsolute, publishNewFile, readBoundedFile, sha256Hex } from "./files.js";
import { errnoOf, failure, ioFailure, type Result, success } from "./result.js";
import { readSourceModule } from "./source.js";

/** Value of the artifact's `format` field. */
export const ARTIFACT_FORMAT = "jarvis-module-artifact";
export const ARTIFACT_FORMAT_VERSION = 1;
/** Conventional file extension of a module artifact. */
export const ARTIFACT_EXTENSION = ".jmod";
/** Largest artifact file accepted, in bytes: the unpacked bound in base64 plus member records. */
export const ARTIFACT_MAX_BYTES = 12 * 1024 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const artifactSchema = z.strictObject({
  format: z.literal(ARTIFACT_FORMAT),
  formatVersion: z.literal(ARTIFACT_FORMAT_VERSION),
  module: z.string().max(64),
  version: z.string().max(64),
  files: z
    .array(
      z.strictObject({
        path: z.string().max(255),
        executable: z.boolean(),
        size: z.int().min(0).max(MODULE_LIMITS.maxFileBytes),
        sha256: z.string().regex(SHA256),
        data: z
          .string()
          .max(Math.ceil(MODULE_LIMITS.maxFileBytes / 3) * 4)
          .regex(BASE64),
      }),
    )
    .min(1)
    .max(MODULE_LIMITS.maxFiles),
});

/** The exact identity a caller pins before installation: module id, version and digest. */
export interface ArtifactPin {
  readonly module: string;
  readonly version: string;
  /** Lowercase hex SHA-256 of the whole artifact file. */
  readonly sha256: string;
}

/** An artifact whose digest, encoding, members and references all passed validation. */
export interface VerifiedArtifact {
  readonly sha256: string;
  readonly size: number;
  readonly content: ModuleContent;
  readonly members: readonly ModuleMember[];
}

export interface PackedArtifact {
  readonly file: string;
  readonly module: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

/**
 * Pack a developer module directory into a new artifact at `outputFile`. The source must pass
 * the same validation installation applies. The artifact is deterministic: the same files
 * always produce the same bytes and digest. An existing output file is never replaced.
 */
export async function packModule(sourceDirectory: string, outputFile: string): Promise<Result<PackedArtifact>> {
  if (!isNormalizedAbsolute(outputFile)) {
    return failure("relative_path");
  }
  const source = await readSourceModule(sourceDirectory);
  if (!source.ok) {
    return source;
  }
  const bytes = Buffer.from(encodeArtifact(source.value.content, source.value.members), "utf8");
  if (bytes.length > ARTIFACT_MAX_BYTES) {
    return failure("too_large");
  }
  try {
    await publishNewFile(dirname(outputFile), basename(outputFile), bytes, 0o644);
  } catch (error) {
    return errnoOf(error) === "EEXIST" ? failure("already_exists") : ioFailure(error);
  }
  const { manifest } = source.value.content;
  return success({ file: outputFile, module: manifest.id, version: manifest.version, sha256: sha256Hex(bytes), size: bytes.length });
}

/**
 * Read and fully validate an artifact. With a pin, the digest of the file's bytes is compared
 * before anything is parsed, and the module id and version must match the pin exactly.
 * Without one (local inspection before pinning) the digest is only reported.
 */
export async function readArtifact(file: string, pin?: ArtifactPin): Promise<Result<VerifiedArtifact>> {
  if (!isNormalizedAbsolute(file)) {
    return failure("relative_path");
  }
  const read = await readBoundedFile(file, ARTIFACT_MAX_BYTES);
  if (!read.ok) {
    return read;
  }
  const digest = sha256Hex(read.value.bytes);
  if (pin !== undefined && digest !== pin.sha256) {
    return failure("digest_mismatch");
  }
  const decoded = decodeArtifact(read.value.bytes);
  if (!decoded.ok) {
    return decoded;
  }
  const { manifest } = decoded.value.content;
  if (pin !== undefined && (manifest.id !== pin.module || manifest.version !== pin.version)) {
    return failure("identity_mismatch");
  }
  return success({ sha256: digest, size: read.value.bytes.length, ...decoded.value });
}

function decodeArtifact(bytes: Buffer): Result<Pick<VerifiedArtifact, "content" | "members">> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return failure("invalid_utf8");
  }
  const json = parseJsonText(text, ARTIFACT_MAX_BYTES);
  if (!json.ok) {
    return failure("invalid_artifact", { issues: json.issues });
  }
  const parsed = validate(artifactSchema, json.value);
  if (!parsed.ok) {
    return failure("invalid_artifact", { issues: parsed.issues });
  }
  const members: ModuleMember[] = [];
  for (const file of parsed.value.files) {
    const data = Buffer.from(file.data, "base64");
    if (data.length !== file.size || sha256Hex(data) !== file.sha256) {
      return failure("digest_mismatch", { path: file.path });
    }
    members.push({ path: file.path, executable: file.executable, bytes: data });
  }
  const content = checkModuleContent(members);
  if (!content.ok) {
    return content;
  }
  const { manifest } = content.value;
  if (manifest.id !== parsed.value.module || manifest.version !== parsed.value.version) {
    return failure("identity_mismatch");
  }
  // Exactly one encoding is accepted, so duplicate keys, reordered fields, padding variants or
  // whitespace cannot give the same module two digests or hide a second value.
  if (encodeArtifact(content.value, members) !== text) {
    return failure("invalid_artifact");
  }
  return success({ content: content.value, members });
}

export function encodeArtifact(content: ModuleContent, members: readonly ModuleMember[]): string {
  const files = members.map((member, index) => ({
    path: member.path,
    executable: member.executable,
    size: member.bytes.length,
    sha256: content.files[index]?.sha256 ?? sha256Hex(member.bytes),
    data: Buffer.from(member.bytes).toString("base64"),
  }));
  const document = {
    format: ARTIFACT_FORMAT,
    formatVersion: ARTIFACT_FORMAT_VERSION,
    module: content.manifest.id,
    version: content.manifest.version,
    files,
  };
  return `${JSON.stringify(document)}\n`;
}
