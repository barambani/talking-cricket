import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export class SkillBundleError extends Error {
  readonly code = "skill_bundle_incomplete" as const;
  readonly missingOrUnreadable: readonly string[];

  constructor(missingOrUnreadable: readonly string[]) {
    super(`skill_bundle_incomplete: ${missingOrUnreadable.join(", ")}`);
    this.name = "SkillBundleError";
    this.missingOrUnreadable = missingOrUnreadable;
  }
}

export const REQUIRED_SKILL_FILES = [
  "skills/review/SKILL.md",
  "skills/review/references/inline-drafts.md",
  "skills/review/references/review-risk-checks.md",
  "skills/review/references/runtime-protocol-review-lenses.md",
  "skills/review/references/scala-review-lenses.md",
  "skills/coordinator/SKILL.md",
  "skills/overlays/runtime-config/SKILL.md",
  "skills/overlays/skills-audit/SKILL.md",
  "skills/shared/final-diff-readiness-contract.md",
  "skills/shared/pylance-session-contract.md",
  "skills/shared/runtime-config-pass.md",
  "skills/shared/scala-fp-defaults.md",
  "skills/shared/skill-context-budget-contract.md",
] as const;

export interface SkillBundle {
  readonly root: string;
  readonly primary: string;
  readonly resources: Readonly<Record<string, string>>;
  readonly loadedPaths: readonly string[];
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export async function loadSkillBundle(root: string): Promise<SkillBundle> {
  const resolvedRoot = resolve(root);
  const missing: string[] = [];
  const resources: Record<string, string> = {};
  const loadedPaths: string[] = [];
  for (const relativePath of REQUIRED_SKILL_FILES) {
    const candidate = resolve(join(resolvedRoot, relativePath));
    if (!isInside(resolvedRoot, candidate)) {
      missing.push(relativePath);
      continue;
    }
    try {
      const text = await readFile(candidate, "utf8");
      if (text.trim().length === 0) {
        missing.push(relativePath);
        continue;
      }
      resources[relativePath] = text;
      loadedPaths.push(relativePath);
    } catch {
      missing.push(relativePath);
    }
  }
  if (missing.length > 0) throw new SkillBundleError(missing);
  const primary = resources["skills/review/SKILL.md"];
  if (primary === undefined) throw new SkillBundleError(["skills/review/SKILL.md"]);
  return {
    root: resolvedRoot,
    primary,
    resources,
    loadedPaths,
  };
}

export function coordinatorInstructions(bundle: SkillBundle): string {
  const text = bundle.resources["skills/coordinator/SKILL.md"];
  if (text === undefined) throw new SkillBundleError(["skills/coordinator/SKILL.md"]);
  return text;
}

export function reviewInstructions(bundle: SkillBundle): string {
  const extras = [
    "skills/review/references/inline-drafts.md",
    "skills/review/references/review-risk-checks.md",
    "skills/review/references/runtime-protocol-review-lenses.md",
    "skills/review/references/scala-review-lenses.md",
    "skills/overlays/runtime-config/SKILL.md",
    "skills/overlays/skills-audit/SKILL.md",
    "skills/shared/final-diff-readiness-contract.md",
    "skills/shared/pylance-session-contract.md",
    "skills/shared/runtime-config-pass.md",
    "skills/shared/scala-fp-defaults.md",
    "skills/shared/skill-context-budget-contract.md",
  ]
    .map((path) => bundle.resources[path])
    .filter((text): text is string => text !== undefined)
    .join("\n\n---\n\n");
  return `${bundle.primary}\n\n---\n\n${extras}`;
}
