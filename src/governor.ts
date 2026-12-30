export type RequestPriority = "write" | "review" | "poll";

export interface GovernorRequest {
  readonly credential: string;
  readonly resource: string;
  readonly endpoint: string;
  readonly priority: RequestPriority;
}

export interface GovernorResourceState {
  readonly resource: string;
  readonly remaining: number | null;
  readonly resetAt: number | null;
  readonly backoffUntil: number | null;
  readonly blockedReason: string | null;
}

export interface GovernorStatus {
  readonly credential: string;
  readonly writeReserve: number;
  readonly resources: readonly GovernorResourceState[];
}

export class GovernorBlockedError extends Error {
  readonly code = "governor_blocked" as const;
  readonly retryAt: number;
  readonly reason: string;

  constructor(retryAt: number, reason: string) {
    super(`governor_blocked: ${reason}`);
    this.name = "GovernorBlockedError";
    this.retryAt = retryAt;
    this.reason = reason;
  }
}

export interface ConditionalObservation {
  readonly complete: boolean;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly coverageBoundary?: string;
}

export function conditionalRequestAllowed(prior: ConditionalObservation | undefined): boolean {
  return (
    prior !== undefined &&
    prior.complete &&
    ((typeof prior.etag === "string" && prior.etag.length > 0) ||
      (typeof prior.lastModified === "string" && prior.lastModified.length > 0))
  );
}

export function interpretConditionalStatus(
  status: number,
  prior: ConditionalObservation | undefined,
): "unchanged_allowed" | "full_read_required" | "ok" {
  if (status === 304) {
    return conditionalRequestAllowed(prior) ? "unchanged_allowed" : "full_read_required";
  }
  return "ok";
}

interface MutableResourceState {
  remaining: number | null;
  resetAt: number | null;
  backoffUntil: number | null;
  blockedReason: string | null;
}

export class GitHubRequestGovernor {
  private readonly now: () => number;
  private readonly writeReserve: number;
  private readonly states = new Map<string, MutableResourceState>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: { readonly now?: () => number; readonly writeReserve?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.writeReserve = options.writeReserve ?? 10;
  }

  private key(credential: string, resource: string): string {
    return `${credential}:${resource}`;
  }

  private getOrCreate(credential: string, resource: string): MutableResourceState {
    const key = this.key(credential, resource);
    let state = this.states.get(key);
    if (state === undefined) {
      state = { remaining: null, resetAt: null, backoffUntil: null, blockedReason: null };
      this.states.set(key, state);
    }
    return state;
  }

  beforeRequest(request: GovernorRequest): void {
    const state = this.getOrCreate(request.credential, request.resource);
    const now = this.now();
    if (state.backoffUntil !== null && state.backoffUntil > now) {
      throw new GovernorBlockedError(state.backoffUntil, state.blockedReason ?? "rate_limited");
    }
    if (state.backoffUntil !== null && state.backoffUntil <= now) {
      state.backoffUntil = null;
      state.blockedReason = null;
    }
    if (state.resetAt !== null && state.resetAt <= now) {
      state.remaining = null;
      state.resetAt = null;
    }
    if (state.remaining !== null) {
      if (state.remaining <= 0) {
        const retryAt = state.resetAt ?? now + 60_000;
        state.backoffUntil = retryAt;
        state.blockedReason = "quota_exhausted";
        throw new GovernorBlockedError(retryAt, "quota_exhausted");
      }
      if (request.priority === "poll" && state.remaining <= this.writeReserve) {
        throw new GovernorBlockedError(now + 60_000, "write_reserve");
      }
    }
  }

  observeHeaders(request: GovernorRequest, headers: Headers | Record<string, string>): void {
    const state = this.getOrCreate(request.credential, request.resource);
    const get = (name: string): string | null => {
      if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
      const record = headers as Record<string, string>;
      const key = Object.keys(record).find((entry) => entry.toLowerCase() === name);
      return key === undefined ? null : record[key] ?? null;
    };
    const remainingText = get("x-ratelimit-remaining");
    if (remainingText !== null && remainingText.trim() !== "") {
      const remaining = Number(remainingText);
      if (Number.isFinite(remaining)) state.remaining = remaining;
    }
    const resetText = get("x-ratelimit-reset");
    if (resetText !== null && resetText.trim() !== "") {
      const reset = Number(resetText);
      if (Number.isFinite(reset)) state.resetAt = reset * 1000;
    }
    const retryAfterText = get("retry-after");
    if (retryAfterText !== null && retryAfterText.trim() !== "") {
      const trimmed = retryAfterText.trim();
      const numeric = Number(trimmed);
      let seconds: number | undefined;
      if (Number.isFinite(numeric) && numeric >= 0) {
        seconds = Math.min(86_400, numeric);
      } else {
        const dateMs = Date.parse(trimmed);
        if (Number.isFinite(dateMs)) {
          seconds = Math.min(86_400, Math.max(0, Math.ceil((dateMs - this.now()) / 1000)));
        }
      }
      if (seconds !== undefined) {
        const until = this.now() + seconds * 1000;
        state.backoffUntil = until;
        state.blockedReason = "rate_limited";
      }
    }
  }

  observeRateLimit(
    credential: string,
    resource: string,
    seconds: number,
    reason = "rate_limited",
  ): void {
    const state = this.getOrCreate(credential, resource);
    state.backoffUntil = this.now() + Math.max(0, seconds) * 1000;
    state.blockedReason = reason;
  }

  state(credential: string): GovernorStatus {
    const resources: GovernorResourceState[] = [];
    for (const [key, value] of this.states.entries()) {
      if (!key.startsWith(`${credential}:`)) continue;
      resources.push({
        resource: key.slice(credential.length + 1),
        remaining: value.remaining,
        resetAt: value.resetAt,
        backoffUntil: value.backoffUntil,
        blockedReason: value.blockedReason,
      });
    }
    return { credential, writeReserve: this.writeReserve, resources };
  }

  async singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return (await existing) as T;
    const task = fn();
    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(key);
    }
  }
}
