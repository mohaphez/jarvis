import { isAbsolute, normalize } from "node:path";

import { destinationOf, parseProfile, PROFILE_VERSION, type ProviderDestination } from "@jarvis/configuration";
import { readPreferenceFile, writePreferenceFile } from "@jarvis/configuration/files";
import { hasControlCharacters } from "@jarvis/sdk";
import { z } from "zod";

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
const OPERATION = /^[a-z][a-z0-9._-]{0,47}$/u;

function loopbackEndpoint(value: string): boolean {
  if (value.length === 0 || value.length > 512 || hasControlCharacters(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "" &&
      Number.isInteger(Number(url.port)) && Number(url.port) >= 1 && Number(url.port) <= 65_535 &&
      url.username === "" && url.password === "" && url.search === "" && url.hash === "" &&
      /^\/[A-Za-z0-9._~/-]*$/u.test(url.pathname) && !url.pathname.includes("..");
  } catch {
    return false;
  }
}

function workspacePath(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !hasControlCharacters(value) &&
    isAbsolute(value) && normalize(value) === value && !(value.length > 1 && value.endsWith("/"));
}

const configSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  endpoint: z.string().refine(loopbackEndpoint, { error: "invalid_endpoint" }),
  model: z.string().min(1).max(128).regex(MODEL),
  workspace: z.string().refine(workspacePath, { error: "invalid_workspace" }),
  allowedOperations: z.array(z.string().regex(OPERATION)).min(1).max(16)
    .refine((items) => new Set(items).size === items.length, { error: "duplicate_operation" }),
  maxCalls: z.int().min(1).max(8),
  maxOutputBytes: z.int().min(1).max(4096),
  timeoutSeconds: z.int().min(1).max(60),
});

export type AgentConfig = z.output<typeof configSchema>;

export type AgentConfigResult =
  | { readonly ok: true; readonly config: AgentConfig | null }
  | { readonly ok: false; readonly reason: "unreadable" | "invalid" };

export const AGENT_DEFAULTS = Object.freeze({
  model: "local-peer",
  workspace: null,
  allowedOperations: Object.freeze(["read"]),
  maxCalls: 1,
  maxOutputBytes: 1024,
  timeoutSeconds: 20,
});

export function parseAgentConfig(value: unknown): AgentConfig | null {
  const parsed = configSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function agentConfigInput(input: Omit<AgentConfig, "version" | "enabled"> & { readonly enabled?: boolean }): AgentConfig | null {
  return parseAgentConfig({ ...input, version: 1, enabled: input.enabled === true });
}

export async function readAgentConfig(profile: string): Promise<AgentConfigResult> {
  const file = await readPreferenceFile(profile, "agent");
  if (!file.ok) return { ok: false, reason: "unreadable" };
  if (file.text === null) return { ok: true, config: null };
  try {
    const config = parseAgentConfig(JSON.parse(file.text));
    return config === null ? { ok: false, reason: "invalid" } : { ok: true, config };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export async function writeAgentConfig(profile: string, config: AgentConfig): Promise<boolean> {
  const valid = parseAgentConfig(config);
  if (valid === null) return false;
  return (await writePreferenceFile(profile, "agent", JSON.stringify(valid))).ok;
}

export function agentDestination(config: AgentConfig): ProviderDestination | null {
  const parsed = parseProfile({
    profileVersion: PROFILE_VERSION,
    reasoning: { provider: "local-agent", environment: "loopback", model: config.model },
  });
  if (!parsed.ok) return null;
  return destinationOf(parsed.value, "reasoning");
}

export function validAgentObjective(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 500 || hasControlCharacters(trimmed) || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return null;
  return trimmed;
}
