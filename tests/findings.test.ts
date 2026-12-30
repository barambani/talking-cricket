import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  CRITICALITY_VALUES,
  criticalityLabel,
  escapeMarkdown,
  inlineCommentLink,
  legacyCriticality,
  markdownLink,
  prLink,
  renderCommentBody,
  sanitizeDisplayText,
} from "../src/findings.ts";

test("criticality labels cover the five-point scale", () => {
  assert.deepEqual([...CRITICALITY_VALUES], ["critical", "important", "medium", "minor", "nitpick"]);
  assert.equal(criticalityLabel("critical"), "Critical");
  assert.equal(criticalityLabel("nitpick"), "Nice to have / nitpick");
});

test("proposed inline comment body and direct file link include all required sections", () => {
  const comment = {
    path: "src/dir/a b.ts",
    line: 42,
    side: "RIGHT" as const,
    criticality: "important" as const,
    title: "Handle empty input",
    explanation: "Empty input reaches the parser without validation.",
    implications: "Malformed requests can crash the handler.",
    minimalFix: "Validate the input and return a typed error before parsing.",
  };
  const body = renderCommentBody(comment);
  assert.ok(body.includes("**Important — Handle empty input**"));
  assert.ok(body.includes("**Explanation:**\n\n" + comment.explanation));
  assert.ok(body.includes("**If unresolved:**\n\nMalformed requests can crash the handler."));
  assert.ok(body.includes("**Minimal proposed fix:**\n\n" + comment.minimalFix));
  assert.equal(
    inlineCommentLink({
      repoFullName: "acme/widget",
      prNumber: 7,
      path: comment.path,
      line: 42,
      side: "RIGHT",
    }),
    `https://github.com/acme/widget/pull/7/files#diff-${createHash("sha256").update(comment.path).digest("hex")}R42`,
  );
  assert.equal(
    inlineCommentLink({
      repoFullName: "acme/widget",
      prNumber: 7,
      path: "src/a.ts",
      line: 5,
      side: "LEFT",
    }),
    `https://github.com/acme/widget/pull/7/files#diff-${createHash("sha256").update("src/a.ts").digest("hex")}L5`,
  );
});


test("PR-level proposed comment body and link include required sections", () => {
  const body = renderCommentBody({
    criticality: "critical",
    title: "CI test job fails",
    explanation: "CI / test fails with missing symbol.",
    implications: "The PR cannot merge while CI is red.",
    minimalFix: "Fix the compile error or rerun after correcting the bump.",
  });
  assert.ok(body.includes("**Critical — CI test job fails**"));
  assert.ok(body.includes("**Explanation:**\n\nCI / test fails with missing symbol."));
  assert.ok(body.includes("**If unresolved:**\n\nThe PR cannot merge while CI is red."));
  assert.ok(body.includes("**Minimal proposed fix:**\n\nFix the compile error or rerun after correcting the bump."));
  assert.equal(prLink("acme/widget", 7), "https://github.com/acme/widget/pull/7");
});

test("legacyCriticality ignores inherited prototype properties", () => {
  for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    assert.equal(legacyCriticality(key), key);
  }
  assert.equal(legacyCriticality("blocker"), "critical");
  assert.equal(legacyCriticality("nit"), "nitpick");
  assert.equal(legacyCriticality("minor"), "minor");
  assert.equal(legacyCriticality(42), 42);
});

test("markdownLink escapes brackets and removes control characters and newlines", () => {
  const link = markdownLink("line1\r\nline2\x07\b[ok]", "https://github.com/acme/widget/pull/7");
  assert.ok(!link.includes("\r"));
  assert.ok(!link.includes("\x07"));
  assert.ok(!link.includes("\b"));
  assert.ok(link.includes("line1 line2"));
  assert.ok(link.includes("\\[ok\\]"));
});

test("markdownLink turns every newline form into spaces instead of joining words", () => {
  const url = "https://github.com/acme/widget/pull/7";
  assert.equal(markdownLink("a\nb", url), `[a b](${url})`);
  assert.equal(markdownLink("a\rb", url), `[a b](${url})`);
  assert.equal(markdownLink("a\r\nb\n\nc", url), `[a b c](${url})`);
  assert.equal(markdownLink("a\u2028b", url), `[a b](${url})`);
  assert.equal(markdownLink("a\u2029b", url), `[a b](${url})`);
  assert.equal(markdownLink("a\fb\vc", url), `[a b c](${url})`);
  const combined = markdownLink("a\u2028b\u2029c\fd\ve", url);
  assert.equal(combined, `[a b c d e](${url})`);
  for (const char of ["\u2028", "\u2029", "\f", "\v"]) {
    assert.ok(!combined.includes(char));
  }
});

test("escapeMarkdown strips C0/C1 controls and normalizes line breaks and tabs", () => {
  assert.equal(escapeMarkdown("a\x1b[2J\nb\r\nc\td\u2028e\u2029f"), "a\\[2J b c d e f");
  assert.equal(escapeMarkdown("x\x07\x9b\u009fy"), "xy");
});

test("display sanitization removes bidi/format controls and treats NEL as whitespace", () => {
  const url = "https://github.com/acme/widget/pull/7";
  assert.equal(sanitizeDisplayText("a\u0085b\u202ec\u2066d"), "a bcd");
  assert.equal(markdownLink("a\u0085b\u202ec\u2066d", url), `[a bcd](${url})`);
  assert.equal(escapeMarkdown("a\u202eb\u0085c"), "ab c");
  const value = sanitizeDisplayText(
    "a\u061cb\u200bc\u200ed\u200fe\u202af\u202bg\u202ch\u202di\u202ej\u2066k\u2067l\u2068m\u2069n\ufeffo",
  );
  assert.equal(value, "abcdefghijklmno");
  for (const char of ["\u061c", "\u200b", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\ufeff"]) {
    assert.ok(!value.includes(char), JSON.stringify(char));
  }
});

test("renderCommentBody sanitizes title newlines/controls and body control characters", () => {
  const body = renderCommentBody({
    criticality: "minor",
    title: "Title\nInjected\u0007",
    explanation: "Line\u0000one\n---\nLine two",
    implications: "impact",
    minimalFix: "fix",
  });
  assert.ok(!body.includes("Title\nInjected"));
  assert.ok(body.includes("**Minor — Title Injected**"));
  assert.ok(!body.includes("\u0000"));
  assert.ok(body.includes("\\---"));
});
