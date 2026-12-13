import { createHash } from "node:crypto";

const MAX_DEPTH = 32;

/**
 * Canonical JSON of plain data: object keys sorted by code unit, no whitespace, finite numbers
 * only. Returns `null` for anything else (functions, symbols, bigint, `undefined`, non-finite
 * numbers, cycles, class instances, deeper than 32 levels), so a value either has exactly one
 * canonical form or is rejected.
 */
export function canonicalJson(value: unknown): string | null {
  return encode(value, 0, new Set());
}

/** SHA-256 hex of canonical text. */
export function fingerprintOf(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function encode(value: unknown, depth: number, ancestors: Set<object>): string | null {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : null;
  }
  if (typeof value !== "object" || depth >= MAX_DEPTH || ancestors.has(value)) {
    return null;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value as unknown[]) {
        const encoded = encode(item, depth + 1, ancestors);
        if (encoded === null) {
          return null;
        }
        items.push(encoded);
      }
      return `[${items.join(",")}]`;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return null;
    }
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const encoded = encode((value as Record<string, unknown>)[key], depth + 1, ancestors);
      if (encoded === null) {
        return null;
      }
      entries.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
