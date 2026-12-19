import type { ModelRequest, ModelRoute, ModelWorker } from "@jarvis/agents";
import { ModelBudget } from "@jarvis/agents";
import { utf8ByteLength } from "@jarvis/sdk";
import { freezeDestination } from "@jarvis/security";

import type { AgentConfig } from "./config.js";
import { agentDestination } from "./config.js";

const MAX_RESPONSE_BYTES = 32 * 1024;

/** Loopback HTTP peer for one explicitly configured reasoning destination. No fallback route. */
export class LocalAgentWorker implements ModelWorker {
  readonly #endpoint: string;

  constructor(endpoint: string) { this.#endpoint = endpoint; }

  async run(request: ModelRequest, signal: AbortSignal): Promise<{ readonly text: string }> {
    const remaining = Math.max(1, request.deadlineAt - Date.now());
    const combined = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    const response = await fetch(this.#endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        destination: request.destination,
        instruction: request.instruction,
        context: request.context,
        ...(request.scope === undefined ? {} : { scope: request.scope }),
        deadlineAt: request.deadlineAt,
        maxOutputBytes: request.maxOutputBytes,
      }),
      signal: combined,
      redirect: "error",
    });
    if (!response.ok || response.body === null) throw new Error("agent_unavailable");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const part: { readonly done: boolean; readonly value?: Uint8Array } = await reader.read();
      if (part.done) break;
      const value = part.value ?? new Uint8Array(0);
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("agent_reply_too_large");
      }
      chunks.push(value);
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined)); }
    catch { throw new Error("agent_invalid_reply"); }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("agent_invalid_reply");
    const record = parsed as Record<string, unknown>;
    if (record["ok"] === false) throw new Error("agent_refused");
    const text = record["text"];
    if (record["ok"] !== true || typeof text !== "string" || utf8ByteLength(text) > request.maxOutputBytes) {
      throw new Error("agent_invalid_reply");
    }
    return { text };
  }
}

export function createAgentRoute(config: AgentConfig, budget: ModelBudget): ModelRoute | null {
  const destination = agentDestination(config);
  if (destination === null) return null;
  const frozen = freezeDestination(destination);
  if (frozen === null) return null;
  return Object.freeze({
    destination: frozen,
    worker: new LocalAgentWorker(config.endpoint),
    consent: Object.freeze({
      covers(candidate: { role: string; provider: string; environment: string; model: string }): boolean {
        return config.enabled && candidate.role === frozen.role && candidate.provider === frozen.provider &&
          candidate.environment === frozen.environment && candidate.model === frozen.model;
      },
    }),
    budget,
  });
}

export function newAgentBudget(config: AgentConfig): ModelBudget {
  return new ModelBudget({ maxCalls: config.maxCalls, maxOutputBytes: config.maxOutputBytes });
}
