import type { CliPorts } from "./ports.js";
import { MENU_COPY as copy } from "./menu-copy.js";

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly help: string;
}

/** Navigation only. A selection is never authorization for a mutation. */
export async function pickMenu(ports: CliPorts, signal: AbortSignal, title: string, items: readonly MenuItem[]): Promise<string | undefined> {
  let focus = 0;
  if (items.length === 0 || items.length > 9) return undefined;
  while (!signal.aborted) {
    menuLine(ports);
    menuLine(ports, title);
    items.forEach((entry, index) => { menuLine(ports, `${index === focus ? ">" : " "} ${String(index + 1)}. ${entry.label}`); });
    menuLine(ports, copy.controls);
    ports.stdout.write("\u001b[?2004h");
    let key;
    try { key = await ports.stdin().menuKey(signal); }
    finally { ports.stdout.write("\u001b[?2004l"); }
    if (key === "quit" || key === "end") { ports.stdin().close(); return undefined; }
    if (key === "back") return undefined;
    if (key === "up") focus = (focus + items.length - 1) % items.length;
    else if (key === "down") focus = (focus + 1) % items.length;
    else if (key === "help") menuLine(ports, items[focus]?.help ?? copy.helpText);
    else if (key === "enter") return items[focus]?.id;
    else if (typeof key === "number" && key <= items.length) return items[key - 1]?.id;
    else menuLine(ports, copy.invalid);
  }
  return undefined;
}

/** Caller supplies trusted copy or bounded, validated terminal-safe display text. */
export function menuLine(ports: CliPorts, message = ""): void {
  ports.stdout.write(menuText(message, ports.stdout.columns));
}

export function menuText(message: string, columns: number): string {
  const width = Math.max(19, columns - 1);
  const lines: string[] = [];
  for (const paragraph of message.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      if (line.length + word.length + 1 > width && line !== "") {
        lines.push(line.trimEnd());
        line = "";
      }
      for (const character of word) {
        if (line.length >= width) {
          lines.push(line.trimEnd());
          line = "";
        }
        line += character;
      }
      line += " ";
    }
    lines.push(line.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}
