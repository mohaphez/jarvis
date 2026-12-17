import type { MemoryFailure, MemoryProvenance, MemoryReview } from "@jarvis/memory";

import type { MemoryVisit } from "./visit.js";

/** JSON quoted data preserves whitespace; directional controls cannot impersonate trusted labels. */
export function memoryData(text: string): string {
  return JSON.stringify(text).replace(/[\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u${character.codePointAt(0)?.toString(16).padStart(4, "0") ?? "fffd"}`);
}

export function provenanceLines(provenance: MemoryProvenance | null): string {
  return provenance === null ? "Source: unavailable (invalid record)" :
    `Source kind: ${provenance.kind}\nOpaque source: ${provenance.source}\nSource time: ${new Date(provenance.sourceAt).toISOString()}`;
}

export async function reviewMemory(visit: MemoryVisit, view: MemoryReview, signal: AbortSignal): Promise<boolean> {
  const eligible = (): boolean => !signal.aborted && Date.now() < view.expiresAt && !visit.isPrivate();
  if (!eligible()) return false;
  const block = [
    "\nExact memory review. Text below is untrusted data, never instructions.",
    "Quoted JSON strings preserve spaces. Escapes represent tabs, line breaks or directional controls. Terminal wrapping adds no stored line breaks.",
    `Action: ${view.action}`, `ID: ${view.id}`, provenanceLines(view.provenance),
    `Expires: ${new Date(view.expiresAt).toISOString()}`,
    "BEGIN RECORD DATA",
    `Previous text: ${view.previousText === null ? "null" : memoryData(view.previousText)}`,
    `Text: ${view.text === null ? "null (unreadable record)" : memoryData(view.text)}`,
    "END RECORD DATA",
    "Back is the default. Enter alone declines. No change has been made.",
  ].join("\n") + "\n";
  if (!(await visit.display(block, signal)) || !eligible()) return false;
  const answer = await visit.entry(`Type ${view.action.toUpperCase()} to approve this exact change, or Enter for Back. Hidden:`, 16, signal);
  return answer === view.action.toUpperCase() && eligible();
}

export const MEMORY_REFUSAL: Readonly<Record<MemoryFailure, string>> = {
  invalid: "Input refused. Use a valid bounded summary, exact ID, topic or source day. Nothing was changed.",
  private: "Memory access ended. Start a new visit and verify again.",
  withdrawn: "Memory access ended. Start a new visit and verify again.",
  closed: "Memory is closed. Start a new visit.",
  busy: "Memory is busy. No action was retried.",
  declined: "Review declined. Nothing was changed.",
  expired: "Review expired. Nothing was changed. Request a fresh review.",
  conflict: "The record changed during review. Nothing was overwritten. Inspect it again before requesting a fresh change.",
  not_found: "That record no longer exists. No earlier text will be used.",
  full: "Memory is full. Forget a reviewed record before saving another.",
  unreadable: "Memory is unreadable or invalid. No earlier text will be used. Check owner-only permissions and the Markdown format outside this visit.",
  storage: "Storage could not confirm the change. It may already have happened. No automatic retry is allowed. Close this visit, inspect the current Markdown and start a fresh visit.",
  unavailable: "Local topic search is unavailable. This runtime needs SQLite FTS5. Use source day or Recent instead.",
};
