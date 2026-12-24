import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {
  CRITICALITY_VALUES,
  criticalityLabel,
  inlineCommentLink,
  prLink,
  renderCommentBody,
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
