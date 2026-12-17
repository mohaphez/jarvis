import type { CliPorts } from "./ports.js";

/** Trusted English copy and validated ASCII identifiers only; never provider or user text. */
export function menuLine(ports: CliPorts, message = ""): void {
  const width = ports.stdout.columns - 1;
  for (const paragraph of message.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      if (line.length + word.length + 1 > width && line !== "") {
        ports.stdout.line(line);
        line = "";
      }
      for (const character of word) {
        if (line.length >= width) {
          ports.stdout.line(line);
          line = "";
        }
        line += character;
      }
      line += " ";
    }
    ports.stdout.line(line.trimEnd());
  }
}
