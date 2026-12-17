/** Verified model bytes handed to the wake worker. */
export interface WakeModelBytes {
  readonly mel: Uint8Array;
  readonly embedding: Uint8Array;
  readonly wake: Uint8Array;
}

/**
 * One reply per chunk (`warming` or `score`), plus `ready` once and `failed` at most once.
 * `score.value` is the model's raw output; the parent validates it.
 */
export type WakeReply =
  | { readonly type: "ready" }
  | { readonly type: "warming" }
  | { readonly type: "score"; readonly value: number }
  | { readonly type: "failed" };

export function isWakeModelBytes(value: unknown): value is WakeModelBytes {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate["mel"] instanceof Uint8Array &&
    candidate["embedding"] instanceof Uint8Array &&
    candidate["wake"] instanceof Uint8Array
  );
}

/** Validates a worker message; a score must still be checked for range by the caller. */
export function isWakeReply(value: unknown): value is WakeReply {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  switch (candidate["type"]) {
    case "ready":
    case "warming":
    case "failed":
      return Object.keys(candidate).length === 1;
    case "score":
      return Object.keys(candidate).length === 2 && typeof candidate["value"] === "number";
    default:
      return false;
  }
}
