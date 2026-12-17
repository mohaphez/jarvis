import { z } from "zod";

import { hasControlCharacters, utf8ByteLength } from "./text.js";
import { type ParseResult, parseJsonText, rejected, validate } from "./validation.js";
import {
  compareVersions,
  ENGINE_VERSION,
  isSemanticVersion,
  MANIFEST_VERSION,
  MAX_VERSION_LENGTH,
} from "./version.js";

/** Largest manifest file accepted, in UTF-8 bytes. */
export const MANIFEST_MAX_BYTES = 64 * 1024;

/**
 * Hard ceilings a manifest may request. A module asks for limits up to these values; the
 * engine enforces whichever is lower, the module's request or local policy.
 */
export const MODULE_LIMIT_CEILINGS = {
  callTimeoutSeconds: 24 * 60 * 60 + 60,
  maxResultBytes: 64 * 1024,
  maxConcurrentCalls: 4,
} as const;

const MAX_SKILLS = 16;
const MAX_CAPABILITIES = 32;
const MAX_SERVERS = 8;
const MAX_TOOLS_PER_SERVER = 32;
const MAX_SETTINGS = 32;
const MAX_ORIGINS = 8;
const MAX_ARGUMENTS = 16;
const MAX_PATH_SEGMENTS = 8;

// Codes reported by custom checks. Fixed strings so issues never echo input.
const UNSAFE_PATH = "unsafe_path";
const UNSAFE_TEXT = "unsafe_text";
const TEXT_TOO_LONG = "text_too_long";
const INVALID_VERSION = "invalid_version";
const INVALID_ORIGIN = "invalid_origin";
const INVALID_URL = "invalid_url";
const DUPLICATE_ID = "duplicate_id";
const UNKNOWN_CAPABILITY = "unknown_capability";
const UNDECLARED_DESTINATION = "undeclared_destination";
const EMPTY_RANGE = "empty_range";
const DEFAULT_OUT_OF_RANGE = "default_out_of_range";
const EMPTY_MODULE = "empty_module";
const UNSUPPORTED_MANIFEST_VERSION = "unsupported_manifest_version";

/** Single-line display text bounded in UTF-8 bytes, without controls or bidi overrides. */
function text(maxBytes: number) {
  return z
    .string()
    .min(1)
    .max(maxBytes)
    .refine((value) => !hasControlCharacters(value), { error: UNSAFE_TEXT })
    .refine((value) => utf8ByteLength(value) <= maxBytes, { error: TEXT_TOO_LONG });
}

const moduleId = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);

/** Identifier unique within one manifest: skills, capabilities, servers and settings. */
const localId = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/);

const toolName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);

const version = z
  .string()
  .max(MAX_VERSION_LENGTH)
  .refine(isSemanticVersion, { error: INVALID_VERSION });

const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

/**
 * A path inside the module's own directory: relative, forward slashes, no `.` or `..`
 * segments, no empty segments, no home or drive prefixes, portable characters only.
 */
export function isSafeModulePath(path: string): boolean {
  if (path.length === 0 || path.length > 255) {
    return false;
  }
  const segments = path.split("/");
  return segments.length <= MAX_PATH_SEGMENTS && segments.every((segment) => SAFE_SEGMENT.test(segment));
}

const modulePath = z.string().max(255).refine(isSafeModulePath, { error: UNSAFE_PATH });

// Lowercase DNS host, optional port. No userinfo, no IP literals with brackets.
const HTTPS_ORIGIN = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::(?:[1-9]\d{0,4}))?$/;
const URL_PATH = /^(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%-]*)*$/;

function isHttpsOrigin(value: string): boolean {
  if (!HTTPS_ORIGIN.test(value)) {
    return false;
  }
  const port = /:(\d+)$/.exec(value)?.[1];
  return port === undefined || Number(port) <= 65_535;
}

const origin = z.string().max(256).refine(isHttpsOrigin, { error: INVALID_ORIGIN });

/** Origin of an HTTPS URL accepted by {@link httpsUrl}. */
function originOf(url: string): string {
  const pathStart = url.indexOf("/", "https://".length);
  return pathStart === -1 ? url : url.slice(0, pathStart);
}

const httpsUrl = z
  .string()
  .max(2048)
  .refine(
    (url) => {
      const base = originOf(url);
      return isHttpsOrigin(base) && URL_PATH.test(url.slice(base.length));
    },
    { error: INVALID_URL },
  );

function uniqueIds<T>(
  items: readonly T[],
  key: (item: T) => string,
  ctx: z.RefinementCtx,
  path: readonly (string | number)[],
): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const id = key(item);
    if (seen.has(id)) {
      ctx.addIssue({ code: "custom", message: DUPLICATE_ID, path: [...path, index] });
    }
    seen.add(id);
  });
}

const skill = z.strictObject({
  id: localId,
  /** Markdown instructions inside the module. Untrusted text, never a permission. */
  path: modulePath.refine((path) => path.endsWith(".md"), { error: UNSAFE_PATH }),
  summary: text(512),
});

const capability = z.discriminatedUnion("kind", [
  /** Computation on supplied input only. */
  z.strictObject({ id: localId, kind: z.literal("local"), summary: text(512) }),
  /** Reads the user's private local data. */
  z.strictObject({ id: localId, kind: z.literal("read-private"), summary: text(512) }),
  /** Reads from the listed network origins. */
  z.strictObject({
    id: localId,
    kind: z.literal("network"),
    summary: text(512),
    origins: z.array(origin).min(1).max(MAX_ORIGINS),
  }),
  /** Changes remote state at the listed origins. Always needs trusted local confirmation. */
  z.strictObject({
    id: localId,
    kind: z.literal("remote-effect"),
    summary: text(512),
    origins: z.array(origin).min(1).max(MAX_ORIGINS),
  }),
]);

const tool = z.strictObject({
  name: toolName,
  /** The requested capability this tool needs. Declaring it grants nothing. */
  capability: localId,
  summary: text(512),
});

const transport = z.discriminatedUnion("type", [
  /** Executable inside the module, started directly with an argument vector. Never a shell. */
  z.strictObject({
    type: z.literal("stdio"),
    command: modulePath,
    args: z.array(text(256)).max(MAX_ARGUMENTS),
  }),
  z.strictObject({ type: z.literal("http"), url: httpsUrl }),
]);

const mcpServer = z.strictObject({
  id: localId,
  transport,
  tools: z.array(tool).min(1).max(MAX_TOOLS_PER_SERVER),
});

const integer = z.int().min(-2_147_483_648).max(2_147_483_647);

const setting = z.discriminatedUnion("type", [
  z.strictObject({ key: localId, type: z.literal("boolean"), summary: text(512), default: z.boolean() }),
  z
    .strictObject({
      key: localId,
      type: z.literal("integer"),
      summary: text(512),
      minimum: integer,
      maximum: integer,
      default: integer,
    })
    .superRefine((value, ctx) => {
      if (value.minimum > value.maximum) {
        ctx.addIssue({ code: "custom", message: EMPTY_RANGE, path: ["maximum"] });
      } else if (value.default < value.minimum || value.default > value.maximum) {
        ctx.addIssue({ code: "custom", message: DEFAULT_OUT_OF_RANGE, path: ["default"] });
      }
    }),
  z
    .strictObject({
      key: localId,
      type: z.literal("text"),
      summary: text(512),
      maxBytes: z.int().min(1).max(1024),
      default: z.string().max(1024),
    })
    .superRefine((value, ctx) => {
      if (hasControlCharacters(value.default)) {
        ctx.addIssue({ code: "custom", message: UNSAFE_TEXT, path: ["default"] });
      } else if (utf8ByteLength(value.default) > value.maxBytes) {
        ctx.addIssue({ code: "custom", message: DEFAULT_OUT_OF_RANGE, path: ["default"] });
      }
    }),
  z
    .strictObject({
      key: localId,
      type: z.literal("choice"),
      summary: text(512),
      options: z.array(localId).min(1).max(16),
      default: localId,
    })
    .superRefine((value, ctx) => {
      uniqueIds(value.options, (option) => option, ctx, ["options"]);
      if (!value.options.includes(value.default)) {
        ctx.addIssue({ code: "custom", message: DEFAULT_OUT_OF_RANGE, path: ["default"] });
      }
    }),
]);

const limits = z.strictObject({
  callTimeoutSeconds: z.int().min(1).max(MODULE_LIMIT_CEILINGS.callTimeoutSeconds),
  maxResultBytes: z.int().min(1).max(MODULE_LIMIT_CEILINGS.maxResultBytes),
  maxConcurrentCalls: z.int().min(1).max(MODULE_LIMIT_CEILINGS.maxConcurrentCalls),
});

const manifestSchema = z
  .strictObject({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: moduleId,
    version,
    name: text(64),
    summary: text(512),
    /** Engine versions this module supports: `minimum` inclusive, `below` exclusive. */
    engine: z.strictObject({ minimum: version, below: version }),
    skills: z.array(skill).max(MAX_SKILLS),
    capabilities: z.array(capability).max(MAX_CAPABILITIES),
    mcpServers: z.array(mcpServer).max(MAX_SERVERS),
    settings: z.array(setting).max(MAX_SETTINGS),
    limits,
  })
  .superRefine((manifest, ctx) => {
    if (compareVersions(manifest.engine.minimum, manifest.engine.below) >= 0) {
      ctx.addIssue({ code: "custom", message: EMPTY_RANGE, path: ["engine", "below"] });
    }
    if (manifest.skills.length === 0 && manifest.mcpServers.length === 0) {
      ctx.addIssue({ code: "custom", message: EMPTY_MODULE, path: [] });
    }
    uniqueIds(manifest.skills, (item) => item.id, ctx, ["skills"]);
    uniqueIds(manifest.capabilities, (item) => item.id, ctx, ["capabilities"]);
    uniqueIds(manifest.mcpServers, (item) => item.id, ctx, ["mcpServers"]);
    uniqueIds(manifest.settings, (item) => item.key, ctx, ["settings"]);

    const capabilities = new Map(manifest.capabilities.map((item) => [item.id, item]));
    manifest.mcpServers.forEach((server, serverIndex) => {
      uniqueIds(server.tools, (item) => item.name, ctx, ["mcpServers", serverIndex, "tools"]);
      const declaredOrigins = new Set<string>();
      server.tools.forEach((item, toolIndex) => {
        const requested = capabilities.get(item.capability);
        if (requested === undefined) {
          ctx.addIssue({
            code: "custom",
            message: UNKNOWN_CAPABILITY,
            path: ["mcpServers", serverIndex, "tools", toolIndex, "capability"],
          });
        } else if (requested.kind === "network" || requested.kind === "remote-effect") {
          requested.origins.forEach((value) => declaredOrigins.add(value));
        }
      });
      // A remote server may only be reached at an origin its tools' capabilities declare.
      if (server.transport.type === "http" && !declaredOrigins.has(originOf(server.transport.url))) {
        ctx.addIssue({
          code: "custom",
          message: UNDECLARED_DESTINATION,
          path: ["mcpServers", serverIndex, "transport", "url"],
        });
      }
    });
  });

/**
 * A validated, deeply frozen module manifest. It describes what a module contains and
 * requests; it grants nothing. Skills are untrusted instructions. Capabilities are requests
 * that local policy may grant, narrow or deny.
 */
export type ModuleManifest = z.output<typeof manifestSchema>;
export type ModuleSkill = ModuleManifest["skills"][number];
export type RequestedCapability = ModuleManifest["capabilities"][number];
export type McpServerDeclaration = ModuleManifest["mcpServers"][number];
export type McpToolDeclaration = McpServerDeclaration["tools"][number];
export type ModuleSetting = ModuleManifest["settings"][number];
export type ModuleLimits = ModuleManifest["limits"];

/**
 * Validate an already-decoded manifest. Rejects unknown fields, unsafe paths, undeclared
 * destinations, out-of-range limits and unsupported manifest versions before any coercion.
 */
export function parseModuleManifest(input: unknown): ParseResult<ModuleManifest> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const declared = (input as { manifestVersion?: unknown }).manifestVersion;
    if (declared !== undefined && declared !== MANIFEST_VERSION) {
      return rejected("manifestVersion", UNSUPPORTED_MANIFEST_VERSION);
    }
  }
  return validate(manifestSchema, input);
}

/** Decode and validate manifest file text, bounded to {@link MANIFEST_MAX_BYTES}. */
export function parseModuleManifestJson(json: string): ParseResult<ModuleManifest> {
  const decoded = parseJsonText(json, MANIFEST_MAX_BYTES);
  return decoded.ok ? parseModuleManifest(decoded.value) : decoded;
}

export type Compatibility =
  | { readonly compatible: true }
  | { readonly compatible: false; readonly reason: "engine_too_old" | "engine_too_new" };

/** Whether `manifest` supports `engineVersion` (defaults to this SDK's engine). */
export function checkEngineCompatibility(
  manifest: ModuleManifest,
  engineVersion: string = ENGINE_VERSION,
): Compatibility {
  if (compareVersions(engineVersion, manifest.engine.minimum) < 0) {
    return { compatible: false, reason: "engine_too_old" };
  }
  if (compareVersions(engineVersion, manifest.engine.below) >= 0) {
    return { compatible: false, reason: "engine_too_new" };
  }
  return { compatible: true };
}
