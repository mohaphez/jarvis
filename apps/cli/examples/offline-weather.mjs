// Offline example of a trusted job host for the terminal client. Synthetic data only: this is
// not a weather service, a provider, a module process or a production feature. The `jarvis`
// command never loads this file and binds no tool.
//
// Build first from the repository root:
//   pnpm --filter @jarvis/cli run build
// Then run it in a terminal:
//   node apps/cli/examples/offline-weather.mjs
//
// It runs the compiled `runCli` for `jarvis run --idle-seconds 10` in a new disposable profile
// with a fake microphone, speaker and voice provider. Nothing is sent anywhere. See
// docs/typescript-cli.md, "Offline tool example", for the steps and what to expect.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { defaultProfile } from "@jarvis/configuration";
import { profilePath, saveProfile } from "@jarvis/configuration/files";
import { ToolExecutor } from "@jarvis/security";

import { runCli, TerminalInput, TerminalOutput } from "../dist/cli.js";

/** Long enough for a full 10 s idle close before the delayed answer, and still bounded. */
export const CALL_TIMEOUT_SECONDS = 45;
/** The synthetic source answers this long after Jarvis calls it. */
export const ANSWER_AFTER_MS = 20_000;
/** Then it tries to answer the same call once more. Only the first answer can count. */
export const SECOND_ANSWER_AFTER_MS = 1_000;

// The decoded manifest the trusted host already holds. Nothing is read from disk or started.
const MANIFEST = {
  manifestVersion: 1, id: "synthetic.weather", version: "1.0.0", name: "Synthetic weather",
  summary: "Offline example data only.", engine: { minimum: "0.1.0", below: "0.2.0" }, skills: [], settings: [],
  capabilities: [{ id: "lookup", kind: "local", summary: "Reads one supplied city, date and units from a fixed table." }],
  mcpServers: [{ id: "weather", transport: { type: "stdio", command: "bin/weather", args: [] },
    tools: [{ name: "forecast", capability: "lookup", summary: "Synthetic forecast for one city and day." }] }],
  limits: { callTimeoutSeconds: CALL_TIMEOUT_SECONDS, maxResultBytes: 512, maxConcurrentCalls: 1 },
};
const TOOL = { module: "synthetic.weather", server: "weather", tool: "forecast" };
/** The only fixed inputs this host ever proposes. Nothing typed in the terminal changes them. */
const INPUTS = { city: "Urmia", date: "2026-12-16", units: "celsius" };
/** The synthetic local table. Invented numbers, not observations. */
const TABLE = new Map([["Urmia 2026-12-16", { highC: 4, lowC: -3 }]]);

/**
 * Registers and binds the synthetic tool on a new executor and pairs it with its fixed inputs.
 * `counts` records what the synthetic source saw; `close` retires the binding.
 */
export function syntheticWeather({ answerAfterMs = ANSWER_AFTER_MS } = {}) {
  const began = performance.now();
  const seconds = () => Number(((performance.now() - began) / 1000).toFixed(1));
  const counts = { calls: [], answerAttempts: [], aborted: 0 };
  const executor = new ToolExecutor(); // the same executor would also serve conversation tool calls
  const registered = executor.register({
    identity: { ...TOOL, version: MANIFEST.version }, capability: MANIFEST.capabilities[0],
    target: { kind: "local" }, limits: MANIFEST.limits,
    validateArguments: (text) => { // canonical JSON text, as for any tool call
      const value = JSON.parse(text);
      const ok = Object.keys(value).join() === "city,date,units" && typeof value.city === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(value.date) && value.units === "celsius";
      return ok ? { ok: true, value } : { ok: false, issues: [{ path: "", code: "invalid_arguments" }] };
    },
  });
  if (!registered) throw new Error("synthetic registration refused");
  // Trusted local implementation: a table read after a delay. No network, process or account.
  const bound = executor.bindIndependentTool({ manifest: MANIFEST, tool: TOOL, dispatch: (call, signal) => new Promise((resolve) => {
    counts.calls.push({ at: seconds(), arguments: JSON.stringify(call.arguments) });
    const row = TABLE.get(`${call.arguments.city} ${call.arguments.date}`);
    const report = row === undefined ? { applied: false, code: "not_in_table" }
      : { applied: true, result: { ...call.arguments, ...row, source: "synthetic" } };
    // Both attempts report for this same call. A call settles once; the second has no effect.
    const answer = () => {
      counts.answerAttempts.push(seconds());
      resolve(report);
    };
    const first = setTimeout(answer, answerAfterMs);
    const second = setTimeout(answer, answerAfterMs + SECOND_ANSWER_AFTER_MS);
    signal.addEventListener("abort", () => {
      if (counts.answerAttempts.length > 0) return; // released after the answer: nothing to stop
      clearTimeout(first);
      clearTimeout(second);
      counts.aborted++;
      resolve({ applied: false, code: "aborted" });
    }, { once: true });
  }) });
  if (!bound.ok) throw new Error(`synthetic binding refused: ${bound.reason}`);
  return {
    executor,
    tool: { source: { id: "synthetic.weather", version: "v1", inputFields: Object.keys(INPUTS), binding: bound.binding }, inputs: { ...INPUTS } },
    counts,
    close: () => bound.binding.close(),
  };
}

/** A fake microphone that never hears speech, a silent speaker and a provider that only connects. */
export function offlineVoice() {
  const counts = { connections: 0, closed: 0, captures: 0 };
  const voice = {
    armWake: () => ({ release() {} }),
    openCapture() {
      counts.captures++;
      let release;
      const released = new Promise((resolve) => { release = resolve; });
      return { frames: { async *[Symbol.asyncIterator]() { await released; } }, release: () => release() };
    },
    openPlayback: () => ({ enqueue: () => true, flush() {}, release() {} }),
  };
  const provider = {
    async connect(request) {
      counts.connections++;
      queueMicrotask(() => request.events({ type: "started" }));
      return { async close() { counts.closed++; return { confirmed: true }; } };
    },
  };
  return { voice, provider, counts };
}

async function main() {
  globalThis.fetch = () => { throw new Error("this example never uses the network"); };
  const directory = await mkdtemp(join(tmpdir(), "jarvis-weather."));
  const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_RUNTIME_DIR: join(directory, "run") };
  const weather = syntheticWeather();
  const offline = offlineVoice();
  const stdin = new TerminalInput(process.stdin);
  const stdout = new TerminalOutput(process.stdout);
  let code = 1;
  try {
    await mkdir(environment.XDG_RUNTIME_DIR, { mode: 0o700 });
    // A synthetic route for the fake provider. No key is stored and nothing connects out.
    const saved = await saveProfile(profilePath(environment), {
      ...defaultProfile(), voice: { provider: "opencode", environment: "hosted", model: "gpt-live-1.1" },
    });
    if (!saved.ok) throw new Error("cannot save the disposable profile");
    code = await runCli(["run", "--idle-seconds", "10"], {
      environment, stdout, stderr: stdout, stdin: () => stdin,
      credentials: () => ({}),
      voice: () => ({ kind: "injected", voice: offline.voice }),
      providers: () => ({ kind: "injected", resolver: () => offline.provider }),
      // This demo cannot observe the desktop: it reports unlocked and never changes. A real
      // embedder must report every lock, revocation and private mode before it applies.
      jobs: { tool: weather.tool, available: () => true, subscribe: () => () => {} },
    });
  } finally {
    stdin.close();
    await stdout.drain(1000);
    weather.close();
    await rm(directory, { recursive: true, force: true });
  }
  const { calls, answerAttempts, aborted } = weather.counts;
  process.stderr.write([
    "Synthetic example summary (seconds since the example started):",
    `  Tool calls: ${calls.length}${calls.map((call) => ` at ${call.at} with ${call.arguments}`).join(";")}.`,
    `  Answer attempts for that call: ${answerAttempts.length}${answerAttempts.length === 0 ? "" : ` at ${answerAttempts.join(" and ")}`}; only the first can settle it. Aborted: ${aborted}.`,
    `  Fake voice: connections opened ${offline.counts.connections}, closed ${offline.counts.closed}; microphone opens ${offline.counts.captures}.`,
    "  The disposable profile was removed.",
    "",
  ].join("\n"));
  return code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
