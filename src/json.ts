export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function parseStringArrayJson(raw: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function serializeJSONValue(key: string, value: unknown, ancestors: Set<object> = new Set()): string | undefined {
  let current = value;
  if (
    (typeof current === "object" && current !== null) ||
    typeof current === "bigint" ||
    typeof current === "function"
  ) {
    const toJSON = (current as { readonly toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      current = toJSON.call(current, key) as unknown;
    }
  }
  if (
    current instanceof Number ||
    current instanceof String ||
    current instanceof Boolean
  ) {
    current = current.valueOf();
  }
  if (
    (typeof current === "object" &&
      current !== null &&
      Object.getPrototypeOf(current) === BigInt.prototype) ||
    typeof current === "bigint"
  ) {
    throw new TypeError("Do not know how to serialize a BigInt");
  }
  if (current === null || typeof current !== "object") {
    if (
      current === undefined ||
      typeof current === "function" ||
      typeof current === "symbol"
    ) {
      return undefined;
    }
    return JSON.stringify(current) ?? "null";
  }
  const objectCurrent = current;
  if (ancestors.has(objectCurrent)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  ancestors.add(objectCurrent);
  try {
    if (Array.isArray(current)) {
      return `[${Array.from(current, (item, index) => serializeJSONValue(String(index), item, ancestors) ?? "null").join(",")}]`;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const entryKey of keys) {
      const serialized = serializeJSONValue(entryKey, record[entryKey], ancestors);
      if (serialized === undefined) continue;
      entries.push(`${JSON.stringify(entryKey)}:${serialized}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    ancestors.delete(objectCurrent);
  }
}

export function stableStringify(value: unknown): string {
  return serializeJSONValue("", value) ?? "null";
}
