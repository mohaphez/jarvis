import type { z } from "zod";

import { utf8ByteLength } from "./text.js";

/**
 * One reason input was rejected. `path` names the offending field using schema keys and array
 * indexes only; `code` is a fixed identifier. Neither ever contains input values, so issues
 * are safe to log even when the rejected input carried a secret.
 */
export interface ValidationIssue {
  readonly path: string;
  readonly code: string;
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const MAX_REPORTED_ISSUES = 32;

/**
 * Validate `input` against a strict schema and return a deeply frozen value or sanitized
 * issues. Never coerces: a present but malformed field is an error, not a default.
 * Shared by every Jarvis contract so all callers report rejections the same way.
 */
export function validate<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): ParseResult<z.output<Schema>> {
  const result = schema.safeParse(input);
  if (result.success) {
    return { ok: true, value: deepFreeze(result.data) };
  }
  return { ok: false, issues: result.error.issues.slice(0, MAX_REPORTED_ISSUES).map(toIssue) };
}

/** Reject `text` before parsing when it exceeds `maxBytes` (UTF-8) or is not JSON. */
export function parseJsonText(text: string, maxBytes: number): ParseResult<unknown> {
  // Every code unit is at least one byte, so the cheap length check bounds the count below.
  if (text.length > maxBytes || utf8ByteLength(text) > maxBytes) {
    return rejected("", "too_large");
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return rejected("", "invalid_json");
  }
}

export function rejected(path: string, code: string): { ok: false; issues: ValidationIssue[] } {
  return { ok: false, issues: [{ path, code }] };
}

function toIssue(issue: z.core.$ZodIssue): ValidationIssue {
  // Custom refinements carry one of our fixed codes as their message; built-in issues use
  // Zod's code. Zod's messages are discarded because some quote rejected keys.
  const code = issue.code === "custom" ? issue.message : issue.code;
  return { path: formatPath(issue.path), code };
}

function formatPath(path: readonly PropertyKey[]): string {
  let formatted = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      formatted += `[${String(segment)}]`;
    } else {
      formatted += formatted === "" ? String(segment) : `.${String(segment)}`;
    }
  }
  return formatted;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}
