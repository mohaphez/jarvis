import { dirname, join } from "node:path";

import { compareVersions, ENGINE_VERSION, hasControlCharacters, isSafeModulePath, isSemanticVersion, utf8ByteLength } from "@jarvis/sdk";
import { parseJsonText, validate } from "@jarvis/sdk/validation";
import { z } from "zod";

import type { ArtifactPin } from "./artifact.js";
import { isNormalizedAbsolute, readBoundedFile, sha256Hex } from "./files.js";
import { failure, type Result, success } from "./result.js";

export const CATALOG_VERSION = 1;
export const CATALOG_MAX_BYTES = 1024 * 1024;
const MAX_MODULES = 512;
const MAX_VERSIONS = 32;
const MAX_QUERY_LENGTH = 128;
const DEFAULT_RESULTS = 20;
const MAX_RESULTS = 100;
const SHA256 = /^[0-9a-f]{64}$/;

function text(maxBytes: number) {
  return z
    .string()
    .min(1)
    .max(maxBytes)
    .refine((value) => !hasControlCharacters(value) && utf8ByteLength(value) <= maxBytes, { error: "unsafe_text" });
}

const version = z.string().refine(isSemanticVersion, { error: "invalid_version" });

const catalogVersionEntry = z
  .strictObject({
    version,
    /** Artifact path relative to the catalog file's directory. Never a URL. */
    artifact: z.string().max(255).refine(isSafeModulePath, { error: "unsafe_path" }),
    sha256: z.string().regex(SHA256),
    engine: z.strictObject({ minimum: version, below: version }),
  })
  .refine((entry) => compareVersions(entry.engine.minimum, entry.engine.below) < 0, {
    error: "empty_range",
    path: ["engine", "below"],
  });

const catalogSchema = z
  .strictObject({
    catalogVersion: z.literal(CATALOG_VERSION),
    modules: z
      .array(
        z.strictObject({
          // The manifest contract owns the id format; installation compares the artifact's id
          // with this value exactly, so a malformed id can never install.
          id: text(64),
          name: text(64),
          summary: text(512),
          versions: z.array(catalogVersionEntry).min(1).max(MAX_VERSIONS),
        }),
      )
      .max(MAX_MODULES),
  })
  .superRefine((catalog, ctx) => {
    const ids = new Set<string>();
    catalog.modules.forEach((module, index) => {
      if (ids.has(module.id)) {
        ctx.addIssue({ code: "custom", message: "duplicate_id", path: ["modules", index, "id"] });
      }
      ids.add(module.id);
      const versions = new Set<string>();
      module.versions.forEach((entry, versionIndex) => {
        // Valid semantic versions without build metadata have one spelling per precedence.
        if (versions.has(entry.version)) {
          ctx.addIssue({ code: "custom", message: "duplicate_version", path: ["modules", index, "versions", versionIndex] });
        }
        versions.add(entry.version);
      });
    });
  });

type CatalogDocument = z.output<typeof catalogSchema>;
export type CatalogModule = CatalogDocument["modules"][number];
export type CatalogVersion = CatalogModule["versions"][number];

/**
 * A validated local catalog. Every artifact it names is a file below `directory`; nothing is
 * downloaded. `sha256` identifies the exact catalog bytes the entries came from.
 */
export interface Catalog {
  readonly directory: string;
  readonly sha256: string;
  readonly modules: readonly CatalogModule[];
}

/** Everything needed to install one catalog entry, including the catalog it came from. */
export interface CatalogInstall extends ArtifactPin {
  readonly artifactFile: string;
  readonly source: CatalogSource;
}

export interface CatalogSource {
  readonly kind: "catalog";
  readonly catalogSha256: string;
  /** Engine range the catalog advertised; installation requires the manifest to match it. */
  readonly engine: CatalogVersion["engine"];
}

export interface CatalogMatch {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  /** Highest compatible release (prereleases only when nothing else fits), or `null`. */
  readonly recommended: string | null;
  readonly versions: readonly { readonly version: string; readonly sha256: string; readonly compatible: boolean }[];
}

/**
 * Load a catalog file. With `sha256`, the catalog's exact bytes must match before parsing, which
 * pins the whole catalog. A failure here only affects module commands; ordinary conversation
 * never reads a catalog.
 */
export async function loadCatalog(file: string, pin: { readonly sha256?: string } = {}): Promise<Result<Catalog>> {
  if (!isNormalizedAbsolute(file)) {
    return failure("relative_path");
  }
  const read = await readBoundedFile(file, CATALOG_MAX_BYTES);
  if (!read.ok) {
    return read;
  }
  const digest = sha256Hex(read.value.bytes);
  if (pin.sha256 !== undefined && pin.sha256 !== digest) {
    return failure("digest_mismatch");
  }
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(read.value.bytes);
  } catch {
    return failure("invalid_utf8");
  }
  const decoded = parseJsonText(json, CATALOG_MAX_BYTES);
  const parsed = decoded.ok ? validate(catalogSchema, decoded.value) : decoded;
  if (!parsed.ok) {
    return failure("invalid_catalog", { issues: parsed.issues });
  }
  return success({ directory: dirname(file), sha256: digest, modules: parsed.value.modules });
}

/**
 * Case-insensitive search over id, name and summary. An empty query lists every module.
 * Results are sorted by id and bounded.
 */
export function searchCatalog(
  catalog: Catalog,
  query: string,
  options: { readonly engineVersion?: string; readonly limit?: number } = {},
): readonly CatalogMatch[] {
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;
  if (!isSemanticVersion(engineVersion) || (options.limit !== undefined && !Number.isFinite(options.limit))) {
    return [];
  }
  const limit = Math.max(1, Math.min(MAX_RESULTS, Math.trunc(options.limit ?? DEFAULT_RESULTS)));
  const needle = query.trim().slice(0, MAX_QUERY_LENGTH).toLowerCase();
  return catalog.modules
    .filter((module) => needle === "" || [module.id, module.name, module.summary].some((field) => field.toLowerCase().includes(needle)))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit)
    .map((module) => ({
      id: module.id,
      name: module.name,
      summary: module.summary,
      recommended: recommendedVersion(module, engineVersion)?.version ?? null,
      versions: module.versions.map((entry) => ({
        version: entry.version,
        sha256: entry.sha256,
        compatible: isCompatible(entry, engineVersion),
      })),
    }));
}

/**
 * Pick one catalog entry for installation: the exact `version` when given, otherwise the
 * recommended compatible version. The result pins module, version, digest and source.
 */
export function resolveCatalogInstall(
  catalog: Catalog,
  id: string,
  options: { readonly version?: string; readonly engineVersion?: string } = {},
): Result<CatalogInstall> {
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;
  if (!isSemanticVersion(engineVersion)) {
    return failure("incompatible_engine");
  }
  const module = catalog.modules.find((candidate) => candidate.id === id);
  if (module === undefined) {
    return failure("not_found");
  }
  const requested = options.version;
  const entry =
    requested === undefined
      ? recommendedVersion(module, engineVersion)
      : module.versions.find((candidate) => candidate.version === requested);
  if (entry === undefined) {
    return failure(requested === undefined ? "incompatible_engine" : "not_found");
  }
  if (!isCompatible(entry, engineVersion)) {
    return failure("incompatible_engine");
  }
  return success({
    module: module.id,
    version: entry.version,
    sha256: entry.sha256,
    artifactFile: join(catalog.directory, entry.artifact),
    source: { kind: "catalog", catalogSha256: catalog.sha256, engine: entry.engine },
  });
}

function recommendedVersion(module: CatalogModule, engineVersion: string): CatalogVersion | undefined {
  const compatible = module.versions
    .filter((entry) => isCompatible(entry, engineVersion))
    .sort((a, b) => compareVersions(b.version, a.version));
  return compatible.find((entry) => !entry.version.includes("-")) ?? compatible[0];
}

function isCompatible(entry: CatalogVersion, engineVersion: string): boolean {
  return compareVersions(engineVersion, entry.engine.minimum) >= 0 && compareVersions(engineVersion, entry.engine.below) < 0;
}
