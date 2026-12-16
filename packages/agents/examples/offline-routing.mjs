// Offline example: a trusted host prefers one suitable read-only tool over reasoning, and uses
// a separately configured reasoning route only when it decided no tool suffices. Synthetic data
// only. Nothing here starts a process, opens a socket, reads a profile, uses an account or
// contacts a provider. The `jarvis` command never loads this file.
//
// Build first from the repository root:
//   pnpm --filter @jarvis/agents run build
// Then run it:
//   node packages/agents/examples/offline-routing.mjs
//
// See packages/agents/README.md, "Preferring a tool over reasoning", for what to expect.
import { fileURLToPath } from "node:url";

import { JobRunner, ModelBudget, prepareSessionJob } from "@jarvis/agents";
import { defaultProfile } from "@jarvis/configuration";
import { SessionEngine, systemClock } from "@jarvis/core";
import { ConsentPolicy, ToolExecutor } from "@jarvis/security";

/** The registered read-only tool: one synthetic module with one local tool. */
export const TOOL = Object.freeze({ module: "synthetic.notes", server: "notes", tool: "lookup" });
export const VERSION = "1.0.0";
export const CAPABILITY = Object.freeze({ id: "lookup", kind: "local", summary: "Reads one supplied topic from a fixed table." });
export const LIMITS = Object.freeze({ callTimeoutSeconds: 5, maxResultBytes: 512, maxConcurrentCalls: 1 });
/** The separately configured reasoning destination. Never the voice destination. */
export const REASONING = Object.freeze({ role: "reasoning", provider: "offline", environment: "synthetic", model: "offline-reasoner" });
/** Invented entries, not real records. */
const TABLE = new Map([["tides", "Tides follow the Moon."], ["atlas", "Atlas is on shelf B2."]]);

/** Accepts exactly `{"topic":"<string>"}` as raw JSON text, as a provider's structured call delivers it. */
export function validateArguments(text) {
  let value;
  try { value = JSON.parse(text); } catch { return { ok: false, issues: [{ path: "", code: "not_json" }] }; }
  const ok = typeof value === "object" && value !== null && Object.keys(value).join() === "topic" && typeof value.topic === "string";
  return ok ? { ok: true, value } : { ok: false, issues: [{ path: "", code: "invalid_arguments" }] };
}

/** The trusted synthetic tool implementation. `calls` records the arguments it received. */
export function syntheticLookup({ answerAfterMs = 20 } = {}) {
  const counts = { calls: [], timers: 0 };
  const dispatch = (invocation, signal) => new Promise((resolve) => {
    counts.calls.push(JSON.stringify(invocation.arguments));
    counts.timers++;
    const timer = setTimeout(() => {
      counts.timers--;
      signal.removeEventListener("abort", stop);
      resolve({ applied: true, result: { topic: invocation.arguments.topic, note: TABLE.get(invocation.arguments.topic) ?? null } });
    }, answerAfterMs);
    const stop = () => { clearTimeout(timer); counts.timers--; resolve({ applied: false, code: "aborted" }); };
    signal.addEventListener("abort", stop, { once: true });
  });
  return { dispatch, counts };
}

/** A synthetic reasoning worker. `requests` records exactly what reached it. */
export function syntheticReasoning({ reply = (request) => ({ text: `Offline answer to: ${request.instruction}` }) } = {}) {
  const counts = { requests: [] };
  const worker = {
    run: async (request) => {
      counts.requests.push({ destination: request.destination, instruction: request.instruction, context: [...request.context] });
      return reply(request);
    },
  };
  return { worker, counts };
}

/** Collects job outcomes for the attached session; `outcome(job)` resolves once it settles. */
export function outcomeSink() {
  const outcomes = new Map();
  const waiting = new Map();
  return {
    outcomes,
    sink: {
      deliver(delivery) {
        if (delivery.type === "outcome") {
          outcomes.set(delivery.job, delivery.outcome);
          waiting.get(delivery.job)?.(delivery.outcome);
          waiting.delete(delivery.job);
        }
        return true;
      },
    },
    outcome: (job) => outcomes.has(job) ? Promise.resolve(outcomes.get(job)) : new Promise((resolve) => { waiting.set(job, resolve); }),
  };
}

/** A synthetic engine with offline voice ports. `voice` counts opened and closed connections. */
export function offlineEngine() {
  const voice = { opened: 0, closed: 0 };
  const engine = new SessionEngine({
    profile: { ...defaultProfile(), voice: { provider: "offline", environment: "synthetic", model: "offline" } },
    voice: {
      armWake: () => ({ release() {} }),
      openCapture: () => ({ frames: { async *[Symbol.asyncIterator]() {} }, release() {} }),
      openPlayback: () => ({ enqueue: () => true, flush() {}, release() {} }),
    },
    policy: { authorizeConnection: async (destination) => ({ allowed: true, destination }) },
    providers: () => ({
      connect: async ({ events }) => {
        voice.opened++;
        queueMicrotask(() => events({ type: "started" }));
        return { close: async () => { voice.closed++; return { confirmed: true }; } };
      },
    }),
  });
  return { engine, voice };
}

/** Start a synthetic conversation and wait until the provider confirmed it. */
export async function activeSession(engine) {
  const started = engine.start();
  if (!started.accepted) throw new Error(`conversation refused: ${started.reason}`);
  for (let i = 0; i < 50 && engine.state !== "active"; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  if (engine.state !== "active") throw new Error("the synthetic conversation did not become active");
  return started.session;
}

async function main() {
  globalThis.fetch = () => { throw new Error("this example never uses the network"); };
  const out = (line) => process.stdout.write(`${line}\n`);
  const { engine, voice } = offlineEngine();
  const executor = new ToolExecutor();
  const results = outcomeSink();
  const jobs = new JobRunner({ sink: results.sink, clock: systemClock });
  const lookup = syntheticLookup();
  const reasoning = syntheticReasoning();
  // One budget for the whole session, shared by every reasoning job in it: one call allowed.
  const budget = new ModelBudget({ maxCalls: 1, maxOutputBytes: 1024 });
  // Consent for exactly this destination, as trusted local UI would record it after asking.
  const consent = new ConsentPolicy();
  if (!consent.grant(REASONING)) throw new Error("reasoning consent refused");
  const route = { destination: REASONING, worker: reasoning.worker, consent, budget };
  let session = null;
  try {
    session = await activeSession(engine);
    jobs.attach(session, () => engine.beginWork());
    executor.register({ identity: { ...TOOL, version: VERSION }, capability: CAPABILITY, target: { kind: "local" }, limits: LIMITS, validateArguments });
    // The session grant comes from trusted local UI. Here the example grants it directly.
    const grant = executor.grant({ module: TOOL.module, version: VERSION, capability: CAPABILITY.id, session, expiresAt: systemClock.now() + 60_000 });
    if (!grant.ok) throw new Error(`grant refused: ${grant.reason}`);
    const host = { execute: (operationId) => executor.execute(operationId, lookup.dispatch) };

    // 1. The host knows a tool answers this request and also has reasoning configured. The tool wins.
    let reasoningReads = 0;
    const choice = {
      tool: { executor, host, tool: { ...TOOL }, argumentsText: '{"topic":"tides"}', parentGrant: grant.id },
      get reasoning() { reasoningReads++; return { route, task: { instruction: "Explain tides." } }; },
    };
    const toolPrepared = prepareSessionJob(choice);
    if (!toolPrepared.ok) throw new Error(`tool refused: ${toolPrepared.reason}`);
    choice.tool.tool.tool = "elsewhere"; // a later change to the caller's object cannot retarget the call
    const toolJob = jobs.start({ key: "call-1", timeoutMs: 5_000, ...toolPrepared.spec });
    const toolOutcome = await results.outcome(toolJob.job.id);
    const repeat = jobs.start({ key: "call-1", timeoutMs: 5_000, ...toolPrepared.spec });
    out(`1. Tool preferred: ${toolPrepared.spec.source.kind} ${toolPrepared.spec.source.tool.module}/${toolPrepared.spec.source.tool.tool}, outcome ${toolOutcome.status}, data ${JSON.stringify(toolOutcome.result?.content.value)}.`);
    out(`   Tool calls ${lookup.counts.calls.length} with ${lookup.counts.calls.join(", ")}; repeated key deduplicated ${repeat.deduplicated}; reasoning reads ${reasoningReads}, worker calls ${reasoning.counts.requests.length}, calls remaining ${budget.remaining}.`);

    // 2. The host decided no tool suffices. Only now is the reasoning route used, with the excerpt it chose.
    const reasoned = prepareSessionJob({ tool: "none", reasoning: { route, task: { instruction: "Compare two invented poems.", context: ["Poem A: synthetic."] } } });
    if (!reasoned.ok) throw new Error(`reasoning refused: ${reasoned.reason}`);
    const modelJob = jobs.start({ key: "turn-2", timeoutMs: 5_000, ...reasoned.spec });
    const modelOutcome = await results.outcome(modelJob.job.id);
    out(`2. No suitable tool: ${reasoned.spec.source.kind} at ${reasoned.spec.source.destination.model}, outcome ${modelOutcome.status}, untrusted ${modelOutcome.result?.untrusted}.`);
    out(`   Worker calls ${reasoning.counts.requests.length}, context sent ${JSON.stringify(reasoning.counts.requests[0]?.context)}, calls remaining ${budget.remaining}.`);

    // 3. The shared allowance is spent: the next reasoning request is refused before any contact.
    const exhausted = prepareSessionJob({ tool: "none", reasoning: { route, task: { instruction: "One more question." } } });
    out(`3. After exhaustion: ${exhausted.ok ? "prepared" : exhausted.reason}; worker calls ${reasoning.counts.requests.length}, calls remaining ${budget.remaining}.`);

    const snapshot = jobs.snapshot();
    if (toolOutcome.status !== "succeeded" || lookup.counts.calls.join() !== '{"topic":"tides"}' || !repeat.deduplicated ||
        reasoningReads !== 0 || toolPrepared.spec.source.tool.tool !== TOOL.tool || modelOutcome.status !== "succeeded" ||
        reasoning.counts.requests.length !== 1 || exhausted.ok || exhausted.reason !== "budget_exhausted" || budget.remaining !== 0 ||
        snapshot.active !== 0 || snapshot.callbacks !== 0) {
      throw new Error("the offline routing journey did not complete as expected");
    }
    out("Synthetic example summary:");
    out(`  Jobs started 2, deduplicated ${snapshot.deduplicated}; tool calls ${lookup.counts.calls.length}; reasoning handoffs ${reasoning.counts.requests.length} of 1 allowed.`);
    return 0;
  } finally {
    jobs.close(); // the session-end order: runner first, then the executor, then the engine
    if (session !== null) executor.endSession(session);
    await engine.stop();
    const after = jobs.snapshot();
    out(`Cleanup: active jobs ${after.active}, callbacks ${after.callbacks}, tool timers ${lookup.counts.timers}, unresolved operations ${executor.unresolved().length}; conversation opened ${voice.opened}, closed ${voice.closed}, state ${engine.state}.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
