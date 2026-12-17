#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { observeDesktopLock, SecretServiceCredentials } from "@jarvis/security";

import { runCli } from "./cli.js";
import { TerminalInput } from "./input.js";
import { TerminalOutput } from "./output.js";

/** Longest wait for queued output before exiting; a stalled reader cannot hold the exit. */
const FLUSH_MS = 1_000;

const stdout = new TerminalOutput(process.stdout);
const runtime = dirname(process.execPath);
const stderr = new TerminalOutput(process.stderr);
let stdin: TerminalInput | undefined;
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const onSignal = (): void => { stdin?.close(); };
for (const signal of signals) process.on(signal, onSignal);

// Production ports only. Nothing here can be redirected by an argument or variable other
// than the XDG/HOME locations and the D-Bus session the keyring uses.
const code = await runCli(process.argv.slice(2), {
  environment: process.env,
  ...(/\/share\/jarvis\/versions\/[a-zA-Z0-9._-]+\/runtime$/u.test(runtime)
    ? { starterDirectory: resolve(runtime, "../../../../../beta-2") } : {}),
  stdout,
  stderr,
  stdin: () => {
    if (stdin === undefined || stdin.closed) stdin = new TerminalInput(process.stdin);
    return stdin;
  },
  credentials: () => new SecretServiceCredentials({ environment: process.env }),
  voice: (wake) => ({ kind: "linux", options: { wake } }),
  providers: (credentials) => ({ kind: "live", credentials }),
  desktopLock: observeDesktopLock,
}).catch(() => {
  stderr.line("Jarvis could not complete the command. No private error details were printed.");
  return 70;
});

stdin?.close();
for (const signal of signals) process.removeListener(signal, onSignal);
await Promise.all([stdout.drain(FLUSH_MS), stderr.drain(FLUSH_MS)]);
process.exit(code);
