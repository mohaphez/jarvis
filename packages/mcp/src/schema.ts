import { hasControlCharacters, type ParseResult, utf8ByteLength, type ValidationIssue } from "@jarvis/sdk";
import { parseJsonText, rejected } from "@jarvis/sdk/validation";
import { MAX_ARGUMENT_BYTES } from "@jarvis/security";

/**
 * The JSON Schema subset Jarvis accepts for MCP tool input. Anything outside it is
 * `unsupported`, never approximated: a keyword the validator would ignore could let through
 * arguments the person did not approve.
 *
 * - Root: `type: "object"` with `properties`, optional `required`, and `additionalProperties`
 *   absent or `false`. Unknown properties are always rejected.
 * - Values: `string` (`minLength`, `maxLength`, `enum`), `integer` and `number` (`minimum`,
 *   `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `enum`), `boolean`, `array` (`items`,
 *   `minItems`, `maxItems`) and nested `object`, at most four levels deep.
 * - Annotations `title`, `default`, `examples`, `format`, `$comment` and root `$schema` are
 *   accepted and dropped. `description` is kept as untrusted server text, whitespace
 *   collapsed, bounded and free of controls.
 * - Not supported: `$ref`, `anyOf`/`oneOf`/`allOf`/`not`, `pattern` (server-supplied regular
 *   expressions), `const`, type unions, `null`, conditional and dependent keywords.
 */
export type SchemaNode =
  | {
      readonly type: "object";
      readonly description?: string;
      readonly properties: Readonly<Record<string, SchemaNode>>;
      readonly required: readonly string[];
    }
  | {
      readonly type: "string";
      readonly description?: string;
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly enum?: readonly string[];
    }
  | {
      readonly type: "integer" | "number";
      readonly description?: string;
      readonly minimum?: number;
      readonly maximum?: number;
      readonly exclusiveMinimum?: number;
      readonly exclusiveMaximum?: number;
      readonly enum?: readonly number[];
    }
  | { readonly type: "boolean"; readonly description?: string }
  | {
      readonly type: "array";
      readonly description?: string;
      readonly items: SchemaNode;
      readonly minItems?: number;
      readonly maxItems?: number;
    };

export type ObjectSchema = Extract<SchemaNode, { type: "object" }>;

const MAX_DEPTH = 4;
const MAX_NODES = 128;
const MAX_PROPERTIES = 32;
const MAX_ENUM = 64;
const MAX_ENUM_STRING_BYTES = 256;
const MAX_DESCRIPTION_BYTES = 512;
const MAX_ISSUES = 8;
const PROPERTY_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const ANNOTATIONS: ReadonlySet<string> = new Set(["title", "default", "examples", "format", "$comment"]);

const KEYWORDS: Readonly<Record<SchemaNode["type"], ReadonlySet<string>>> = {
  object: new Set(["type", "description", "properties", "required", "additionalProperties"]),
  string: new Set(["type", "description", "minLength", "maxLength", "enum"]),
  integer: new Set(["type", "description", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum"]),
  number: new Set(["type", "description", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum"]),
  boolean: new Set(["type", "description"]),
  array: new Set(["type", "description", "items", "minItems", "maxItems"]),
};

class Unsupported extends Error {}

/**
 * Normalize a server's `inputSchema` into the supported subset: keys sorted, annotations
 * dropped, deeply frozen. `null` when the schema uses anything outside the subset or exceeds
 * its bounds. The result's JSON text is stable, so it can be fingerprinted.
 */
export function normalizeInputSchema(input: unknown): ObjectSchema | null {
  const budget = { nodes: 0 };
  try {
    const node = normalizeNode(input, 1, budget, true);
    return node.type === "object" ? node : null;
  } catch (error) {
    if (error instanceof Unsupported) {
      return null;
    }
    throw error;
  }
}

function normalizeNode(input: unknown, depth: number, budget: { nodes: number }, root: boolean): SchemaNode {
  budget.nodes += 1;
  if (depth > MAX_DEPTH || budget.nodes > MAX_NODES || !isPlainObject(input)) {
    throw new Unsupported();
  }
  const type = input["type"];
  if (typeof type !== "string" || !Object.hasOwn(KEYWORDS, type)) {
    throw new Unsupported();
  }
  const kind = type as SchemaNode["type"];
  for (const key of Object.keys(input)) {
    // A present `null` is never "absent": no keyword, annotation included, accepts it.
    if (
      input[key] === null ||
      (!KEYWORDS[kind].has(key) && !ANNOTATIONS.has(key) && !(root && key === "$schema" && typeof input[key] === "string"))
    ) {
      throw new Unsupported();
    }
  }
  const description = optionalDescription(input["description"]);
  const annotated = description === undefined ? {} : { description };
  switch (kind) {
    case "object":
      return freeze({ type: kind, ...annotated, ...normalizeObject(input, depth, budget) });
    case "string": {
      const minLength = optionalCount(input["minLength"]);
      const maxLength = optionalCount(input["maxLength"]);
      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
        throw new Unsupported();
      }
      const values = optionalEnum(input["enum"], (value): value is string =>
        typeof value === "string" && utf8ByteLength(value) <= MAX_ENUM_STRING_BYTES,
      );
      return freeze({
        type: kind,
        ...annotated,
        ...(minLength === undefined ? {} : { minLength }),
        ...(maxLength === undefined ? {} : { maxLength }),
        ...(values === undefined ? {} : { enum: values }),
      });
    }
    case "integer":
    case "number": {
      const isValue = kind === "integer" ? Number.isSafeInteger : Number.isFinite;
      const bounds = {
        minimum: optionalNumber(input["minimum"]),
        maximum: optionalNumber(input["maximum"]),
        exclusiveMinimum: optionalNumber(input["exclusiveMinimum"]),
        exclusiveMaximum: optionalNumber(input["exclusiveMaximum"]),
      };
      const values = optionalEnum(input["enum"], (value): value is number => typeof value === "number" && isValue(value));
      return freeze({
        type: kind,
        ...annotated,
        ...Object.fromEntries(Object.entries(bounds).filter(([, value]) => value !== undefined)),
        ...(values === undefined ? {} : { enum: values }),
      });
    }
    case "boolean":
      return freeze({ type: kind, ...annotated });
    case "array": {
      const minItems = optionalCount(input["minItems"]);
      const maxItems = optionalCount(input["maxItems"]);
      if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
        throw new Unsupported();
      }
      return freeze({
        type: kind,
        ...annotated,
        items: normalizeNode(input["items"], depth + 1, budget, false),
        ...(minItems === undefined ? {} : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
      });
    }
  }
}

function normalizeObject(
  input: Record<string, unknown>,
  depth: number,
  budget: { nodes: number },
): Pick<ObjectSchema, "properties" | "required"> {
  const additional = input["additionalProperties"];
  if (additional !== undefined && additional !== false) {
    throw new Unsupported();
  }
  // Defaults apply only to an absent keyword; null was refused above.
  const declared = input["properties"] === undefined ? {} : input["properties"];
  if (!isPlainObject(declared)) {
    throw new Unsupported();
  }
  const names = Object.keys(declared).sort();
  if (names.length > MAX_PROPERTIES || !names.every((name) => PROPERTY_NAME.test(name) && !RESERVED_NAMES.has(name))) {
    throw new Unsupported();
  }
  // Object.fromEntries defines own data properties; no prototype setter is reachable.
  const properties = Object.fromEntries(
    names.map((name) => [name, normalizeNode(declared[name], depth + 1, budget, false)] as const),
  );
  const required = input["required"] === undefined ? [] : input["required"];
  if (
    !Array.isArray(required) ||
    !required.every((name): name is string => typeof name === "string" && Object.hasOwn(properties, name)) ||
    new Set(required).size !== required.length
  ) {
    throw new Unsupported();
  }
  return { properties: Object.freeze(properties), required: Object.freeze([...required].sort()) };
}

function optionalDescription(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Unsupported();
  }
  const collapsed = value.replace(/[\t\n\r ]+/g, " ").trim();
  if (hasControlCharacters(collapsed) || utf8ByteLength(collapsed) > MAX_DESCRIPTION_BYTES) {
    throw new Unsupported();
  }
  return collapsed.length === 0 ? undefined : collapsed;
}

function optionalCount(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Unsupported();
  }
  return value as number;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Unsupported();
  }
  return value;
}

function optionalEnum<T>(value: unknown, isMember: (item: unknown) => item is T): readonly T[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_ENUM ||
    !value.every(isMember) ||
    new Set(value).size !== value.length
  ) {
    throw new Unsupported();
  }
  return Object.freeze([...value]);
}

// Validation ----------------------------------------------------------------------------

/**
 * Validate an MCP tool call's arguments, supplied as JSON text, against a normalized schema.
 *
 * The input contract: `proposal.arguments` for an MCP tool is a string of JSON text. Anything
 * else is refused at once, without reading it. The text is refused by length, then by UTF-8
 * size, above the executor's {@link MAX_ARGUMENT_BYTES}, before it is parsed. Only the decoded
 * value, at most 16 KiB of JSON, is ever traversed, so every object, key list, array and string
 * the schema check visits is bounded by that text. Returns a fresh value holding only declared
 * fields, never coerced, or sanitized issues (paths from schema keys, fixed codes).
 */
export function validateArgumentsText(schema: ObjectSchema, input: unknown): ParseResult<unknown> {
  if (typeof input !== "string") {
    return rejected("", "expected_json_text");
  }
  const decoded = parseJsonText(input, MAX_ARGUMENT_BYTES);
  if (!decoded.ok) {
    return decoded;
  }
  const issues: ValidationIssue[] = [];
  const value = check(schema, decoded.value, "", issues);
  return issues.length === 0 ? { ok: true, value } : { ok: false, issues: issues.slice(0, MAX_ISSUES) };
}

function check(schema: SchemaNode, input: unknown, path: string, issues: ValidationIssue[]): unknown {
  if (issues.length >= MAX_ISSUES) {
    return undefined;
  }
  const fail = (code: string): unknown => {
    issues.push({ path, code });
    return undefined;
  };
  switch (schema.type) {
    case "object": {
      if (!isPlainObject(input)) {
        return fail("invalid_type");
      }
      for (const key of Object.keys(input)) {
        if (!Object.hasOwn(schema.properties, key)) {
          // The key is input; report the object path only.
          return fail("unrecognized_keys");
        }
      }
      for (const name of schema.required) {
        if (!Object.hasOwn(input, name)) {
          issues.push({ path: join(path, name), code: "required" });
        }
      }
      const entries: [string, unknown][] = [];
      for (const [name, child] of Object.entries(schema.properties)) {
        if (Object.hasOwn(input, name)) {
          entries.push([name, check(child, input[name], join(path, name), issues)]);
        }
      }
      return Object.fromEntries(entries);
    }
    case "string": {
      if (typeof input !== "string") {
        return fail("invalid_type");
      }
      const length = codePoints(input, (schema.maxLength ?? Number.MAX_SAFE_INTEGER) + 1);
      if ((schema.minLength !== undefined && length < schema.minLength) || (schema.maxLength !== undefined && length > schema.maxLength)) {
        return fail("invalid_length");
      }
      return schema.enum === undefined || schema.enum.includes(input) ? input : fail("invalid_value");
    }
    case "integer":
    case "number": {
      if (typeof input !== "number" || !(schema.type === "integer" ? Number.isSafeInteger(input) : Number.isFinite(input))) {
        return fail("invalid_type");
      }
      if (
        (schema.minimum !== undefined && input < schema.minimum) ||
        (schema.maximum !== undefined && input > schema.maximum) ||
        (schema.exclusiveMinimum !== undefined && input <= schema.exclusiveMinimum) ||
        (schema.exclusiveMaximum !== undefined && input >= schema.exclusiveMaximum)
      ) {
        return fail("out_of_range");
      }
      return schema.enum === undefined || schema.enum.includes(input) ? input : fail("invalid_value");
    }
    case "boolean":
      return typeof input === "boolean" ? input : fail("invalid_type");
    case "array": {
      if (!Array.isArray(input)) {
        return fail("invalid_type");
      }
      if ((schema.minItems !== undefined && input.length < schema.minItems) || (schema.maxItems !== undefined && input.length > schema.maxItems)) {
        return fail("invalid_length");
      }
      return input.map((item: unknown, index) => check(schema.items, item, `${path}[${String(index)}]`, issues));
    }
  }
}

function join(path: string, name: string): string {
  return path === "" ? name : `${path}.${name}`;
}

/** Code points in `text`, counting no further than `limit`. */
function codePoints(text: string, limit: number): number {
  let count = 0;
  for (let index = 0; index < text.length && count < limit; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index++;
      }
    }
    count++;
  }
  return count;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function freeze<T extends object>(value: T): T {
  return Object.freeze(value);
}
