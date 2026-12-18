import { utf8ByteLength } from "@jarvis/sdk";
import { z } from "zod";

/**
 * The pinned MCP subset. Jarvis is a client that speaks `initialize`, `notifications/initialized`,
 * `tools/list` (paginated), `tools/call`, `notifications/cancelled` and answers `ping`. It
 * declares no client capabilities, so a server has no roots, sampling or elicitation authority;
 * every other server request is answered "method not found".
 *
 * Versions: the client offers the newest; it accepts the server's answer only from this list,
 * otherwise it disconnects, as the specification requires. Batches (removed in 2025-06-18)
 * are not accepted.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const OFFERED_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const METHOD_NOT_FOUND = -32601;

/** Request identifiers the client issues: positive safe integers. */
const requestId = z.union([z.int().min(0), z.string().max(128)]);

const errorObject = z.object({ code: z.int(), message: z.string().max(4096) });

const method = z.string().max(128);

/**
 * The four JSON-RPC message shapes. Which one applies is decided first by which of `id`,
 * `result`, `error` and `method` are present, so the shapes are disjoint: a message carrying
 * both `result` and `error`, or a response field beside `method`, matches none. Other fields
 * (MCP `_meta` inside results and params, future extensions) are allowed and ignored.
 */
const shapes = {
  result: z.object({ jsonrpc: z.literal("2.0"), id: requestId, result: z.record(z.string(), z.unknown()) }),
  error: z.object({ jsonrpc: z.literal("2.0"), id: requestId.nullable(), error: errorObject }),
  request: z.object({ jsonrpc: z.literal("2.0"), id: requestId, method, params: z.unknown().optional() }),
  notification: z.object({ jsonrpc: z.literal("2.0"), method, params: z.unknown().optional() }),
};

export type Inbound =
  | { readonly kind: "result"; readonly id: number | string; readonly result: Record<string, unknown> }
  | { readonly kind: "error"; readonly id: number | string | null; readonly code: number }
  | { readonly kind: "request"; readonly id: number | string; readonly method: string }
  | { readonly kind: "notification"; readonly method: string; readonly params: unknown };

/** Classify one decoded line. `null` for anything that is not exactly one valid message. */
export function parseInbound(line: string): Inbound | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    return null;
  }
  const has = (key: string): boolean => Object.hasOwn(decoded, key);
  const response = has("result") || has("error");
  if (has("result") && has("error")) {
    return null;
  }
  if (response) {
    if (has("method") || !has("id")) {
      return null;
    }
    if (has("result")) {
      const parsed = shapes.result.safeParse(decoded);
      return parsed.success ? { kind: "result", id: parsed.data.id, result: parsed.data.result } : null;
    }
    const parsed = shapes.error.safeParse(decoded);
    // The server's error text is never kept.
    return parsed.success ? { kind: "error", id: parsed.data.id, code: parsed.data.error.code } : null;
  }
  if (has("id")) {
    const parsed = shapes.request.safeParse(decoded);
    return parsed.success ? { kind: "request", id: parsed.data.id, method: parsed.data.method } : null;
  }
  const parsed = shapes.notification.safeParse(decoded);
  return parsed.success ? { kind: "notification", method: parsed.data.method, params: parsed.data.params } : null;
}

const startProgress = z.object({
  progressToken: z.uuid(),
  progress: z.literal(0),
  total: z.number().positive().max(Number.MAX_SAFE_INTEGER),
});

/** Module text and every other progress field are discarded. */
export function parseStartProgress(params: unknown): { readonly token: string; readonly total: number } | null {
  const parsed = startProgress.safeParse(params);
  return parsed.success ? { token: parsed.data.progressToken, total: parsed.data.total } : null;
}

// Results -------------------------------------------------------------------------------

const initializeResult = z.object({
  protocolVersion: z.string().max(32),
  capabilities: z.object({ tools: z.object({}).loose() }).loose(),
  serverInfo: z.object({ name: z.string().max(256), version: z.string().max(256) }).loose(),
});

/** The negotiated version, or `null` when unsupported or the server has no tools capability. */
export function negotiatedVersion(result: Record<string, unknown>): string | null {
  const parsed = initializeResult.safeParse(result);
  if (!parsed.success) {
    return null;
  }
  const version = parsed.data.protocolVersion;
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version) ? version : null;
}

export const MAX_CURSOR_BYTES = 1024;

const listToolsResult = z.object({
  tools: z.array(z.object({ name: z.string().max(128), inputSchema: z.unknown() }).loose()).max(64),
  nextCursor: z
    .string()
    .max(MAX_CURSOR_BYTES)
    .refine((cursor) => utf8ByteLength(cursor) <= MAX_CURSOR_BYTES)
    .optional(),
});

export interface ListedTool {
  readonly name: string;
  readonly inputSchema: unknown;
}

/** One `tools/list` page. Server descriptions, titles and annotations are dropped. */
export function parseToolPage(
  result: Record<string, unknown>,
): { readonly tools: readonly ListedTool[]; readonly nextCursor: string | undefined } | null {
  const parsed = listToolsResult.safeParse(result);
  if (!parsed.success) {
    return null;
  }
  return {
    tools: parsed.data.tools.map((tool) => ({ name: tool.name, inputSchema: tool.inputSchema })),
    nextCursor: parsed.data.nextCursor,
  };
}

const MAX_CONTENT_BLOCKS = 64;

const callToolResult = z.object({
  content: z.array(z.object({ type: z.string().max(64), text: z.unknown().optional() }).loose()).max(MAX_CONTENT_BLOCKS).default([]),
  structuredContent: z.record(z.string(), z.json()).optional(),
  isError: z.boolean().optional(),
});

/**
 * What a module tool returned, as data. Every string in it is untrusted server output: it
 * may contain instructions, and must be presented to a model as quoted tool output, never as
 * system or user text. Only text and structured content are kept; other blocks are counted.
 */
export interface McpToolOutput {
  readonly source: "mcp_tool_output";
  readonly isError: boolean;
  readonly text: readonly string[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly omittedBlocks: number;
}

export function parseToolOutput(result: Record<string, unknown>): McpToolOutput | null {
  const parsed = callToolResult.safeParse(result);
  if (!parsed.success) {
    return null;
  }
  const text: string[] = [];
  let omittedBlocks = 0;
  for (const block of parsed.data.content) {
    if (block.type === "text" && typeof block.text === "string") {
      text.push(block.text);
    } else {
      omittedBlocks += 1;
    }
  }
  const { structuredContent } = parsed.data;
  return {
    source: "mcp_tool_output",
    isError: parsed.data.isError === true,
    text,
    ...(structuredContent === undefined ? {} : { structuredContent }),
    omittedBlocks,
  };
}
