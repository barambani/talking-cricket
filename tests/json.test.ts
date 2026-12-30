import test from "node:test";
import assert from "node:assert/strict";
import { stableStringify } from "../src/json.ts";

test("stableStringify uses nested JSON semantics plus top-level null fallback for undefined, functions, symbols and array holes", () => {
  const withUndefined = {
    b: 1,
    a: undefined,
    fn: () => 1,
    sym: Symbol("x"),
  };
  assert.equal(stableStringify(withUndefined), '{"b":1}');
  const sparse = [1, undefined, 2];
  sparse.length = 4;
  assert.equal(stableStringify(sparse), "[1,null,2,null]");
  assert.equal(stableStringify(undefined), "null");
  assert.equal(stableStringify(() => 1), "null");
  assert.equal(stableStringify(Symbol("x")), "null");
});

test("stableStringify sorts keys and keeps prototype-like own keys as JSON data", () => {
  const parsed = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":{"d":2,"c":[3]}}') as Record<string, unknown>;
  const serialized = stableStringify(parsed);
  assert.equal(
    serialized,
    '{"__proto__":{"polluted":true},"a":{"c":[3],"d":2},"b":1}',
  );
  const reparsed = JSON.parse(serialized) as Record<string, unknown>;
  assert.deepEqual(reparsed.a, { c: [3], d: 2 });
  assert.equal(reparsed.b, 1);
  assert.equal(Object.hasOwn(reparsed, "__proto__"), true);
  assert.deepEqual(reparsed["__proto__"], { polluted: true });
});

test("stableStringify honors toJSON, Date and boxed primitives like JSON.stringify", () => {
  assert.equal(stableStringify(new Date(0)), JSON.stringify(new Date(0)));
  assert.equal(stableStringify(new Date(0)), '"1970-01-01T00:00:00.000Z"');
  const custom = { b: 1, toJSON() { return { b: 1, a: 2 }; } };
  assert.equal(stableStringify(custom), '{"a":2,"b":1}');
  assert.equal(stableStringify(new Number(3)), "3");
  assert.equal(stableStringify(new String("x")), '"x"');
  assert.equal(stableStringify(new Boolean(true)), "true");
  const withUndefinedToJSON = {
    keep: 1,
    drop: { toJSON() { return undefined; } },
  };
  assert.equal(stableStringify(withUndefinedToJSON), '{"keep":1}');
  const keyed = {
    outer: {
      toJSON(key: string) {
        return { key };
      },
    },
  };
  assert.equal(stableStringify(keyed), '{"outer":{"key":"outer"}}');
});


test("stableStringify matches JSON for functions with toJSON and rejects boxed BigInt", () => {
  const f = Object.assign(() => 1, { toJSON: () => ({ b: 2, a: 1 }) });
  assert.equal(stableStringify(f), '{"a":1,"b":2}');
  assert.throws(() => stableStringify(Object(1n)), TypeError);
});


test("stableStringify rejects circular structures with TypeError", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => stableStringify(cyclic), TypeError);
});
