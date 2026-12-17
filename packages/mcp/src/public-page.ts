import { isProxy } from "node:util/types";

import { hasControlCharacters, utf8ByteLength } from "@jarvis/sdk";

/*
 * A read-only projection of supplied synthetic public-page data: one fixed page, one fixed
 * layout, approved fields of exactly one entry. The trusted host's in-memory peer calls it for
 * each `tools/call`, so the page data is checked at the operation, never at discovery.
 *
 * This reads nothing. It never fetches, navigates, follows a redirect, runs a selector or keeps
 * a page: the observation is plain data the host supplies. It is not a website permission, a
 * network capability or a browser, and nothing here works for any other page or layout.
 */

/** The one page identity and layout this projection accepts. HTTPS on a reserved example domain. */
export const PUBLIC_PAGE = Object.freeze({
  url: "https://www.example.com/catalog",
  layout: "synthetic-catalog/1",
});

const PAGE_ORIGIN = new URL(PUBLIC_PAGE.url).origin;

/** Each approvable field selection and the entry fields it returns, in output order. */
const SELECTIONS = Object.freeze({
  title: Object.freeze(["title"]),
  availability: Object.freeze(["availability"]),
  "title,availability": Object.freeze(["title", "availability"]),
} as const);

type Selection = keyof typeof SELECTIONS;
type SelectedField = (typeof SELECTIONS)[Selection][number];

const MAX_KEY_LENGTH = 32;

/**
 * The input schema the peer lists. The page identity and the field selections are enums, so
 * the reviewed fingerprint covers them; the job approval then shows the exact page, key and
 * selection as the call's string arguments.
 */
export const PUBLIC_PAGE_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: Object.freeze({
    page: Object.freeze({ type: "string", enum: Object.freeze([PUBLIC_PAGE.url]), description: "Fixed page identity." }),
    key: Object.freeze({ type: "string", minLength: 1, maxLength: MAX_KEY_LENGTH, description: "Entry key." }),
    fields: Object.freeze({ type: "string", enum: Object.freeze(Object.keys(SELECTIONS)), description: "Approved fields." }),
  }),
  required: Object.freeze(["page", "key", "fields"]),
  additionalProperties: false,
});

/** Bounds checked before any supplied row is read. */
const LIMITS = Object.freeze({ entries: 16, urlBytes: 256, layoutBytes: 64 });

/** The row layout: exactly these fields, each a non-empty string within its UTF-8 byte bound. */
const ROW_BYTES = Object.freeze({ key: 128, title: 256, availability: 64, shelf: 64 });

/** The supplied observation's top level; nothing else is accepted. */
const PAGE_KEYS = ["url", "redirected", "access", "layout", "entries"] as const;
const ENTRY_KEYS = Object.keys(ROW_BYTES);
const REQUEST_KEYS = ["page", "key", "fields"] as const;

/** Non-public access states the observation can report, each its own refusal. */
const ACCESS_REFUSALS = Object.freeze({ login: "login_required", challenge: "challenge", private: "not_public" } as const);

/**
 * Why nothing was returned. A fixed code only: no page text, value or key is ever part of it.
 * `malformed` and `too_large` concern the supplied observation, `invalid_request` the arguments.
 */
export type PublicPageRefusal =
  | "invalid_request"
  | "malformed"
  | "too_large"
  | "wrong_origin"
  | "wrong_page"
  | "redirected"
  | "not_public"
  | "login_required"
  | "challenge"
  | "layout_changed"
  | "not_found"
  | "ambiguous";

/** The selected fields of the one matching entry. Untrusted page text, never an instruction. */
export type PublicPageEntry = Readonly<Partial<Record<SelectedField, string>>>;

export type PublicPageProjection =
  | { readonly ok: true; readonly entry: PublicPageEntry }
  | { readonly ok: false; readonly reason: PublicPageRefusal };

/**
 * Project the approved fields of one entry from a supplied observation of {@link PUBLIC_PAGE}.
 * `request` is the `tools/call` arguments; `observation` is plain data with exactly
 * `{ url, redirected, access, layout, entries: [{ key, title, availability, shelf }] }`.
 *
 * Fails closed, without a partial answer, on malformed or oversized data, another origin or
 * page, a redirect, non-public access, another layout, or zero or several matching entries.
 * Values are compared exactly; nothing is trimmed, case-folded or inferred from page text.
 */
export function projectPublicPage(observation: unknown, request: unknown): PublicPageProjection {
  const args = plainRecord(request, REQUEST_KEYS);
  const selected = args === null ? null : selection(args["fields"]);
  const key = args?.["key"];
  if (selected === null || args?.["page"] !== PUBLIC_PAGE.url || !boundedText(key, ROW_BYTES.key) ||
      Array.from(key).length > MAX_KEY_LENGTH) {
    return refuse("invalid_request");
  }

  // The page itself: shape and bounds first, then identity, state and layout. No row is read yet.
  const page = plainRecord(observation, PAGE_KEYS);
  if (page === null || typeof page["redirected"] !== "boolean" || typeof page["access"] !== "string") {
    return refuse("malformed");
  }
  const { url, access, layout, entries } = page;
  const count = plainArrayLength(entries);
  if (!boundedText(url, LIMITS.urlBytes) || !boundedText(layout, LIMITS.layoutBytes) || count === null) {
    return refuse("malformed");
  }
  const identity = pageIdentity(url);
  if (identity !== null) {
    return refuse(identity);
  }
  if (page["redirected"]) {
    return refuse("redirected");
  }
  if (access !== "public") {
    return refuse(Object.hasOwn(ACCESS_REFUSALS, access) ? ACCESS_REFUSALS[access as keyof typeof ACCESS_REFUSALS] : "malformed");
  }
  if (layout !== PUBLIC_PAGE.layout) {
    return refuse("layout_changed");
  }
  if (count > LIMITS.entries) {
    return refuse("too_large");
  }

  // Rows: every one must fit the layout and its bounds before any can answer.
  let match: Record<string, unknown> | null = null;
  let matches = 0;
  for (let index = 0; index < count; index++) {
    const row = plainRecord(ownDataValue(entries, String(index)), ENTRY_KEYS);
    if (row === null) {
      return refuse("malformed");
    }
    const checked = checkRow(row);
    if (checked !== null) {
      return refuse(checked);
    }
    if (row["key"] === key) {
      match = row;
      matches++;
    }
  }
  if (match === null) {
    return refuse("not_found");
  }
  if (matches > 1) {
    return refuse("ambiguous");
  }
  const entry: Partial<Record<SelectedField, string>> = {};
  for (const field of selected) {
    entry[field] = match[field] as string;
  }
  return { ok: true, entry: Object.freeze(entry) };
}

/** The entry fields of an approvable selection; `null` for anything else. */
function selection(value: unknown): readonly SelectedField[] | null {
  return typeof value === "string" && Object.hasOwn(SELECTIONS, value) ? SELECTIONS[value as Selection] : null;
}

/** `null` when `url` is exactly the fixed page. Any other spelling is not that page. */
function pageIdentity(url: string): "wrong_origin" | "wrong_page" | null {
  if (url === PUBLIC_PAGE.url) {
    return null;
  }
  return URL.canParse(url) && new URL(url).origin === PAGE_ORIGIN ? "wrong_page" : "wrong_origin";
}

function checkRow(row: Record<string, unknown>): "malformed" | "too_large" | null {
  for (const [name, maxBytes] of Object.entries(ROW_BYTES)) {
    const value = row[name];
    if (typeof value !== "string" || value.length === 0) {
      return "malformed";
    }
    if (value.length > maxBytes || utf8ByteLength(value) > maxBytes) {
      return "too_large";
    }
    if (hasControlCharacters(value)) {
      return "malformed";
    }
  }
  return null;
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxBytes &&
    utf8ByteLength(value) <= maxBytes &&
    !hasControlCharacters(value)
  );
}

/**
 * Exactly `keys` as own enumerable data properties of a plain object, read without invoking a
 * getter; otherwise `null`.
 */
function plainRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || isProxy(value)) {
      return null;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return null;
    }
    const names = Reflect.ownKeys(value);
    if (names.length !== keys.length || !keys.every((key) => names.includes(key))) {
      return null;
    }
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
        return null;
      }
      copy[key] = descriptor.value;
    }
    return copy;
  } catch {
    return null;
  }
}

/** The length of a plain array, read before any element; otherwise `null`. */
function plainArrayLength(value: unknown): number | null {
  try {
    if (isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    if (value.length <= LIMITS.entries && Reflect.ownKeys(value).length !== value.length + 1) return null;
    return value.length;
  } catch {
    return null;
  }
}

/** An own data property's value, without invoking a getter. A hole, accessor or trap is `undefined`. */
function ownDataValue(target: unknown, key: string): unknown {
  try {
    const descriptor = typeof target === "object" && target !== null ? Object.getOwnPropertyDescriptor(target, key) : undefined;
    return descriptor?.enumerable === true && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function refuse(reason: PublicPageRefusal): PublicPageProjection {
  return { ok: false, reason };
}
