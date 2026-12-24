import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SkillBundleError,
  coordinatorInstructions,
  loadSkillBundle,
  reviewInstructions,
} from "../src/skills.ts";

test("loadSkillBundle loads the installed repository skill bundle and references", async () => {
  const bundle = await loadSkillBundle(process.cwd());
  assert.ok(bundle.primary.includes("Review a change"));
  assert.ok(bundle.loadedPaths.includes("skills/review/SKILL.md"));
  assert.ok(bundle.loadedPaths.includes("skills/overlays/runtime-config/SKILL.md"));
  assert.ok(bundle.loadedPaths.includes("skills/shared/final-diff-readiness-contract.md"));
  assert.ok(bundle.loadedPaths.includes("skills/coordinator/SKILL.md"));
  const instructions = reviewInstructions(bundle);
  assert.ok(instructions.includes("Review a change"));
  assert.ok(instructions.includes("criticality"));
  assert.ok(instructions.includes("runtime configuration"));
  const coordination = coordinatorInstructions(bundle);
  assert.ok(coordination.includes("Consolidate reviewer reports"));
  assert.ok(coordination.includes("may raise or lower it"));
  assert.ok(coordination.includes("minimalFix"));
});

test("loadSkillBundle fails closed when a required resource is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tc-skills-"));
  try {
    await mkdir(join(dir, "skills", "review"), { recursive: true });
    await writeFile(join(dir, "skills", "review", "SKILL.md"), "# only file", "utf8");
    await assert.rejects(
      async () => await loadSkillBundle(dir),
      (error: unknown) => {
        assert.ok(error instanceof SkillBundleError);
        assert.equal(error.code, "skill_bundle_incomplete");
        assert.ok(error.missingOrUnreadable.includes("skills/review/references/inline-drafts.md"));
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
