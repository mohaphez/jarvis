import { hasControlCharacters } from "@jarvis/sdk";

import { validateCapabilityInput } from "@jarvis/agents";

/** Reviewed installed-module adapter identity and the fixed tool it may run. */
export interface ReviewedAdapterPin {
  readonly module: string;
  readonly version: string;
  readonly sha256: string;
  readonly capability: string;
  readonly server: string;
  readonly tool: string;
  readonly fingerprint: string;
}

/** One reviewed installed local tool beyond Timer, with adapter-specific parsing and receipts. */
export interface ReviewedInstalledAdapter {
  readonly id: string;
  readonly label: string;
  readonly diagnosticsPrefix: string;
  readonly action: "text-stats";
  readonly lifetime: "independent-job";
  readonly verificationDefault: boolean;
  readonly command: string;
  readonly ownerGuidance: string;
  readonly pin: ReviewedAdapterPin;
  readonly inputFields: readonly string[];
  readonly maxResultBytes: number;
  validateFields(fields: unknown): Readonly<Record<string, string>> | null;
  parseSpeech(input: unknown): Readonly<Record<string, string>> | null;
  parseTyped(input: string): Readonly<Record<string, string>> | null;
  acceptResult(argumentsValue: unknown, structuredContent: unknown, isError: unknown): boolean;
  resultText(structuredContent: unknown): string | null;
}

export const REVIEWED_TEXT_STATS: ReviewedInstalledAdapter = Object.freeze({
  id: "text-stats",
  label: "Text Stats",
  diagnosticsPrefix: "textStats",
  action: "text-stats",
  lifetime: "independent-job",
  verificationDefault: false,
  command: "wordcount",
  ownerGuidance: "Say “Count the words in hello world” or type wordcount <text>.",
  pin: Object.freeze({
    module: "text-stats",
    version: "0.1.0",
    sha256: "5a68c591535b95b45d24e6f893cfbd6d044702aafdbdd5e22efcb4480bb4ca98",
    capability: "text-stats",
    server: "text-stats",
    tool: "analyze_text",
    fingerprint: "75c8b2c316b14ef58b85db6e96e56dd128f211e25e5a5b10f3576907f8a4329a",
  }),
  inputFields: Object.freeze(["text"]),
  maxResultBytes: 1024,
  validateFields: textFieldsRecord,
  parseSpeech,
  parseTyped,
  acceptResult: acceptTextStatsResult,
  resultText: textStatsResultText,
});

export const REVIEWED_INSTALLED_ADAPTERS: readonly ReviewedInstalledAdapter[] = Object.freeze([REVIEWED_TEXT_STATS]);

const MAX_TEXT_CHARS = 300;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/u;
const SPEECH_PATTERNS: readonly RegExp[] = [
  /^(?:(?:hey|okay|ok|please)[,\s]+)*(?:(?:jarvis)[,\s]+)?(?:please\s+)?count\s+(?:the\s+)?words?\s+in\s+(.+)$/iu,
  /^(?:(?:hey|okay|ok|please)[,\s]+)*(?:(?:jarvis)[,\s]+)?(?:please\s+)?how\s+many\s+words\s+are\s+in\s+(.+)$/iu,
];

function textFields(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0 || text.length > MAX_TEXT_CHARS || !PRINTABLE_ASCII.test(text) || hasControlCharacters(text)) return null;
    const checked = validateCapabilityInput(
      [{ name: "text", minLength: 1, maxLength: MAX_TEXT_CHARS, pattern: PRINTABLE_ASCII }],
      { text },
    );
    return checked.ok ? checked.fields : null;
  }
  return null;
}

function textFieldsRecord(value: unknown): Readonly<Record<string, string>> | null {
  const record = observableRecord(value, ["text"]);
  return record === null ? null : textFields(record["text"]);
}

function parseSpeech(input: unknown): Readonly<Record<string, string>> | null {
  if (typeof input !== "string" || input.length === 0 || input.length > 400 || /[\p{Cc}\p{Cf}]/u.test(input)) return null;
  const trimmed = input.trim().replace(/\s+/gu, " ");
  for (const pattern of SPEECH_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (match?.[1] !== undefined) return textFields(match[1]);
  }
  return null;
}

function parseTyped(input: string): Readonly<Record<string, string>> | null {
  if (typeof input !== "string" || input.length > 400 || /[\p{Cc}\p{Cf}]/u.test(input)) return null;
  return textFields(input);
}

function expectedCounts(text: string): { readonly words: number; readonly characters: number } | null {
  if (text.length === 0 || text.length > MAX_TEXT_CHARS || !PRINTABLE_ASCII.test(text)) return null;
  return { words: (text.match(/\S+/gu) ?? []).length, characters: text.length };
}

function observableRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const own = Object.keys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) return null;
  return value as Record<string, unknown>;
}

function acceptTextStatsResult(argumentsValue: unknown, structuredContent: unknown, isError: unknown): boolean {
  if (isError !== false) return false;
  const args = observableRecord(argumentsValue, ["text"]);
  const content = observableRecord(structuredContent, ["words", "characters"]);
  if (args === null || content === null || typeof args["text"] !== "string") return false;
  const expected = expectedCounts(args["text"]);
  if (expected === null) return false;
  const words = content["words"];
  const characters = content["characters"];
  return Number.isSafeInteger(words) && Number.isSafeInteger(characters) &&
    words === expected.words && characters === expected.characters;
}

function textStatsResultText(structuredContent: unknown): string | null {
  const content = observableRecord(structuredContent, ["words", "characters"]);
  if (content === null) return null;
  const words = content["words"];
  const characters = content["characters"];
  if (typeof words !== "number" || typeof characters !== "number" || !Number.isSafeInteger(words) || !Number.isSafeInteger(characters) ||
      words < 0 || words > MAX_TEXT_CHARS || characters < 0 || characters > MAX_TEXT_CHARS) return null;
  return `Text Stats: ${String(words)} word${words === 1 ? "" : "s"}, ${String(characters)} character${characters === 1 ? "" : "s"}.`;
}

export interface SelectedReviewedAdapter {
  readonly adapter: ReviewedInstalledAdapter;
  readonly fields: Readonly<Record<string, string>>;
}

/** Select one reviewed additional adapter from a completed local-speech phrase. */
export function selectReviewedAdapter(input: unknown): SelectedReviewedAdapter | null {
  for (const adapter of REVIEWED_INSTALLED_ADAPTERS) {
    const fields = adapter.parseSpeech(input);
    if (fields !== null) return Object.freeze({ adapter, fields });
  }
  return null;
}

/** Select one reviewed adapter from a typed owner command; fields are null when arguments are missing/invalid. */
export function selectTypedAdapterCommand(line: string): { readonly adapter: ReviewedInstalledAdapter; readonly fields: Readonly<Record<string, string>> | null } | null {
  const trimmed = line.trim();
  const first = trimmed.split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
  for (const adapter of REVIEWED_INSTALLED_ADAPTERS) {
    if (first !== adapter.command) continue;
    const rest = trimmed.slice(first.length).trim();
    return { adapter, fields: adapter.parseTyped(rest) };
  }
  return null;
}
