#!/usr/bin/env node
import { SecretServiceCredentials } from "@jarvis/security";

import { runCli } from "./cli.js";
import { TerminalInput } from "./input.js";
import { TerminalOutput } from "./output.js";

/** Longest wait for queued output before exiting; a stalled reader cannot hold the exit. */
const FLUSH_MS = 1_000;

const stdout = new TerminalOutput(process.stdout);
const stderr = new TerminalOutput(process.stderr);
let stdin: TerminalInput | undefined;

// Production ports only. Nothing here can be redirected by an argument or variable other
// than the XDG/HOME locations and the D-Bus session the keyring uses.
const code = await runCli(process.argv.slice(2), {
  environment: process.env,
  stdout,
  stderr,
  stdin: () => (stdin ??= new TerminalInput(process.stdin)),
  credentials: () => new SecretServiceCredentials({ environment: process.env }),
  voice: (wake) => ({ kind: "linux", options: { wake } }),
  providers: (credentials) => ({ kind: "live", credentials }),
});

stdin?.close();
await Promise.all([stdout.drain(FLUSH_MS), stderr.drain(FLUSH_MS)]);
process.exit(code);
