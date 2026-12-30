import type { ModelProfile } from "./config.ts";
import type { TokenUsage } from "./providers.ts";

export type ReviewerPhase =
  | "preparing"
  | "checking_capacity"
  | "compacting"
  | "calling_model"
  | "thinking"
  | "streaming_response"
  | "validating_report";

interface ReviewerCompletedBase {
  readonly kind: "review.reviewer_completed";
  readonly slot: number;
  readonly total: number;
  readonly usage?: TokenUsage;
  readonly round?: number;
}

export type ReviewerCompletedEvent =
  | (ReviewerCompletedBase & {
      readonly status: "accepted";
      readonly assessment: "complete" | "incomplete";
      readonly findings: number;
      readonly gaps: number;
      readonly blocking: boolean;
    })
  | (ReviewerCompletedBase & {
      readonly status: "failed" | "invalid";
      readonly errorKind: string;
    });

export type ActivityEvent =
  | {
      readonly kind: "review.started";
      readonly repoFullName: string;
      readonly prNumber: number;
      readonly profile: ModelProfile;
      readonly reviewerCount: number;
      readonly watchId?: string;
      readonly activationId?: string;
    }
  | {
      readonly kind: "review.evidence_fetched";
      readonly title: string;
      readonly fileNames: readonly string[];
      readonly files: number;
      readonly filesComplete: boolean;
      readonly discussionComplete: boolean;
      readonly issueComments: number;
      readonly reviewComments: number;
      readonly reviews: number;
    }
  | {
      readonly kind: "review.reviewer_started";
      readonly slot: number;
      readonly estimatedInputTokens?: number;
      readonly round?: number;
    }
  | {
      readonly kind: "review.reviewer_activity";
      readonly slot: number;
      readonly phase: ReviewerPhase;
    }
  | ReviewerCompletedEvent
  | {
      readonly kind: "review.synthesis_started";
      readonly reportCount: number;
      readonly round?: number;
    }
  | {
      readonly kind: "review.synthesis_activity";
      readonly phase: ReviewerPhase;
    }
  | { readonly kind: "review.synthesis_completed" }
  | { readonly kind: "review.satisfaction_started" }
  | {
      readonly kind: "review.satisfaction_checked";
      readonly satisfied: boolean;
    }
  | {
      readonly kind: "review.followup_requested";
      readonly round: number;
      readonly slots: readonly number[];
      readonly feedback: string;
    }
  | { readonly kind: "review.frozen" }
  | { readonly kind: "review.unconverged" }
  | { readonly kind: "review.failed" };

export type ActivityListener = (event: ActivityEvent) => void;
