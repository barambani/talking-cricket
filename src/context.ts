import { createHash } from "node:crypto";

export const DEFAULT_SAFETY_MARGIN = 0.1;
export const COMPACTION_RESERVE_TOKENS = 2048;

export interface ContextMessage {
  readonly role: "system" | "developer" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly reasoningContent?: string;
}

export type ContextMessageRole = ContextMessage["role"];

export interface CompatibilityKey {
  readonly provider: string;
  readonly apiFamily: string;
  readonly endpoint: string;
  readonly model: string;
  readonly effort: string;
  readonly adapterContractVersion: string;
}

export interface ReasoningAttachment {
  readonly compatibilityKey: CompatibilityKey;
  readonly contextIdentity: string;
  readonly boundItemIndex: number;
  readonly boundItemDigest: string;
  readonly data: string;
}

export interface CapacityProfile {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface CapacityCheck {
  readonly rawEstimate: number;
  readonly safetyMargin: number;
  readonly outputReserve: number;
  readonly compactionReserve: number;
  readonly totalRequired: number;
  readonly contextWindow: number;
  readonly admissible: boolean;
}

export class CapacityError extends Error {
  readonly code = "capacity_exhausted" as const;
  readonly check: CapacityCheck;

  constructor(check: CapacityCheck) {
    super("capacity_exhausted");
    this.name = "CapacityError";
    this.check = check;
  }
}

export class CompactionError extends Error {
  readonly code = "compaction_failed" as const;

  constructor(message: string) {
    super(`compaction_failed: ${message}`);
    this.name = "CompactionError";
  }
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4) + 1;
}

export function estimateMessagesTokens(messages: readonly ContextMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message.role) + estimateTokens(message.content);
    if (message.reasoningContent !== undefined) {
      total += estimateTokens(message.reasoningContent);
    }
  }
  return total;
}

export function contextItemDigest(message: ContextMessage): string {
  return createHash("sha256")
    .update(JSON.stringify({ role: message.role, content: message.content }))
    .digest("hex");
}

export function compatibilityKeyFor(
  capabilities: {
    readonly provider: string;
    readonly apiFamily: string;
    readonly endpoint: string;
    readonly model: string;
    readonly effort: string;
    readonly adapterContractVersion: string;
  },
): CompatibilityKey {
  return {
    provider: capabilities.provider,
    apiFamily: capabilities.apiFamily,
    endpoint: capabilities.endpoint,
    model: capabilities.model,
    effort: capabilities.effort,
    adapterContractVersion: capabilities.adapterContractVersion,
  };
}

export function sameCompatibilityKey(a: CompatibilityKey, b: CompatibilityKey): boolean {
  return (
    a.provider === b.provider &&
    a.apiFamily === b.apiFamily &&
    a.endpoint === b.endpoint &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.adapterContractVersion === b.adapterContractVersion
  );
}

export function attachmentValid(
  attachment: ReasoningAttachment,
  key: CompatibilityKey,
  item: ContextMessage,
  itemIndex: number,
  contextIdentity: string,
): boolean {
  return (
    sameCompatibilityKey(attachment.compatibilityKey, key) &&
    attachment.contextIdentity === contextIdentity &&
    attachment.boundItemIndex === itemIndex &&
    attachment.boundItemDigest === contextItemDigest(item)
  );
}

export function checkCapacity(input: {
  readonly profile: CapacityProfile;
  readonly messages: readonly ContextMessage[];
  readonly jsonSchema?: unknown;
  readonly safetyMargin?: number;
  readonly compactionReserve?: number;
  readonly outputReserve?: number;
}): CapacityCheck {
  const rawEstimate =
    estimateMessagesTokens(input.messages) +
    (input.jsonSchema === undefined ? 0 : estimateTokens(JSON.stringify(input.jsonSchema)));
  const safetyMargin = Math.ceil(rawEstimate * (input.safetyMargin ?? DEFAULT_SAFETY_MARGIN));
  const outputReserve = input.outputReserve ?? input.profile.maxOutputTokens;
  const compactionReserve = input.compactionReserve ?? COMPACTION_RESERVE_TOKENS;
  const totalRequired = rawEstimate + safetyMargin + outputReserve + compactionReserve;
  return {
    rawEstimate,
    safetyMargin,
    outputReserve,
    compactionReserve,
    totalRequired,
    contextWindow: input.profile.contextWindow,
    admissible: totalRequired <= input.profile.contextWindow,
  };
}

export function assertCapacity(input: Parameters<typeof checkCapacity>[0]): CapacityCheck {
  const check = checkCapacity(input);
  if (!check.admissible) throw new CapacityError(check);
  return check;
}

export async function compactMessages(
  messages: readonly ContextMessage[],
  summarize: (older: readonly ContextMessage[]) => Promise<string> | string,
  keepRecent = 2,
): Promise<readonly ContextMessage[]> {
  if (keepRecent < 1) throw new CompactionError("keepRecent must be positive");
  if (messages.length <= keepRecent) return [...messages];
  const splitAt = messages.length - keepRecent;
  const older = messages.slice(0, splitAt);
  const recent = messages.slice(splitAt);
  const summary = (await summarize(older)).trim();
  if (summary.length === 0) throw new CompactionError("checkpoint is empty");
  const checkpoint: ContextMessage = {
    role: "system",
    content: `Checkpoint (CP1-CP4):\n${summary}`,
  };
  return [checkpoint, ...recent];
}
