// Optional local build. Produce audio files only, never open an audio device.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { timerPhrases } from "../../packages/voice/dist/timer-phrases.js";

const directory = process.argv[2];
if (!directory) throw new Error("Specify an empty output directory.");
process.umask(0o077);
mkdirSync(directory);
const hashes = {};
for (const [key, phrase] of timerPhrases) {
  const file = join(directory, key + ".wav");
  execFileSync("flite", ["-voice", "slt", "-setf", "duration_stretch=0.76", "-t", phrase, "-o", file]);
  const wav = readFileSync(file);
  if (wav.length > 64_044 || wav.readUInt32LE(24) !== 16_000) throw new Error("Unexpected audio for " + key);
  hashes[key] = createHash("sha256").update(wav).digest("hex");
}
const manifest = JSON.stringify(hashes);
writeFileSync(join(directory, "manifest.json"), manifest);
console.log(createHash("sha256").update(manifest).digest("hex"));
