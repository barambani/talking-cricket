import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { asRecord } from "./json.ts";
import {
  GitHubRequestGovernor,
  GovernorBlockedError,
  conditionalRequestAllowed,
  interpretConditionalStatus,
  type ConditionalObservation,
  type RequestPriority,
} from "./governor.ts";
import { NOOP_LOGGER, type Logger } from "./log.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type GitHubErrorCode =
  | "unauthenticated"
  | "permission_denied"
  | "rate_limited"
  | "not_found"
  | "validation_failed"
  | "network_unknown"
  | "governor_blocked"
  | "invalid_url";

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    code: GitHubErrorCode,
    message: string,
    options: { readonly status?: number; readonly retryAfterSeconds?: number } = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "GitHubError";
    this.code = code;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface ParsedPrUrl {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly repoFullName: string;
  readonly canonicalUrl: string;
}

export interface GitHubUser {
  readonly id: number;
  readonly login: string;
  readonly principal: string;
}

export interface PullSummary {
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly draft: boolean;
  readonly merged: boolean;
  readonly userLogin: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly headRepoFullName: string;
  readonly baseRepoFullName: string;
  readonly requestedReviewers: readonly string[];
  readonly requestedTeams: readonly string[];
  readonly updatedAt: string;
}

export interface PullFile {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly patch?: string;
}

export interface DiscussionItem {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly inReplyToId?: string;
}

export interface EvidencePrior {
  readonly files?: StreamPrior<readonly PullFile[]>;
  readonly issueComments?: StreamPrior<readonly DiscussionItem[]>;
  readonly reviewComments?: StreamPrior<readonly DiscussionItem[]>;
  readonly reviews?: StreamPrior<readonly DiscussionItem[]>;
}

export interface PostedIds {
  readonly reviews?: ReadonlySet<string>;
  readonly issueComments?: ReadonlySet<string>;
  readonly reviewComments?: ReadonlySet<string>;
}

export interface CheckAnnotationEvidence {
  readonly path?: string;
  readonly startLine?: number;
  readonly annotationLevel?: string;
  readonly title?: string;
  readonly message: string;
}

export type CheckRunLog =
  | { readonly status: "available"; readonly excerpt: string }
  | { readonly status: "unavailable"; readonly error?: string }
  | { readonly status: "not_attempted" };

export interface CheckRunEvidence {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly title?: string;
  readonly summary?: string;
  readonly text?: string;
  readonly detailsUrl?: string;
  readonly htmlUrl?: string;
  readonly annotations: readonly CheckAnnotationEvidence[];
  readonly annotationsComplete: boolean;
  readonly annotationError?: string;
  readonly log: CheckRunLog;
}

export interface CommitStatusEvidence {
  readonly context: string;
  readonly state: string;
  readonly description?: string;
  readonly targetUrl?: string;
}

export type CIEvidence =
  | {
      readonly status: "available";
      readonly totalCount: number;
      readonly passedCount: number;
      readonly failedCount: number;
      readonly cancelledCount: number;
      readonly pendingCount: number;
      readonly skippedCount: number;
      readonly checkRuns: readonly CheckRunEvidence[];
      readonly statuses: readonly CommitStatusEvidence[];
      readonly complete: boolean;
      readonly statusesComplete: boolean;
    }
  | { readonly status: "unavailable"; readonly error: string };

export interface PullEvidence {
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly draft: boolean;
  readonly merged: boolean;
  readonly userLogin: string;
  readonly baseSha: string;
  readonly headSha: string;
  /** Legacy field name: populated with the PR base SHA; an actual merge base is not computed. */
  readonly mergeBaseSha: string;
  readonly headRepoFullName: string;
  readonly baseRepoFullName: string;
  readonly requestedReviewers: readonly string[];
  readonly requestedTeams: readonly string[];
  readonly files: readonly PullFile[];
  readonly filesComplete: boolean;
  readonly issueComments: readonly DiscussionItem[];
  readonly reviewComments: readonly DiscussionItem[];
  readonly reviews: readonly DiscussionItem[];
  readonly discussionComplete: boolean;
  readonly comparisonFingerprint: string;
  readonly fetchedAt: number;
  readonly validators?: {
    readonly issueComments: StreamValidator;
    readonly reviewComments: StreamValidator;
    readonly reviews: StreamValidator;
    readonly files: StreamValidator;
  };
  readonly ci?: CIEvidence;
}

export interface InlineDraft {
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT" | "LEFT";
  readonly body: string;
}

export interface MarkerMatch {
  readonly type: "review" | "issue_comment" | "review_comment";
  readonly id: string;
  readonly body: string;
}

export interface StreamValidator {
  readonly complete: boolean;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly coverageBoundary: string;
}

export type StreamPrior<T> = Omit<StreamValidator, "coverageBoundary"> & {
  readonly coverageBoundary?: string;
  readonly cached?: T;
};

export interface DiscussionStreamResult {
  readonly items: readonly DiscussionItem[];
  readonly complete: boolean;
  readonly notModified: boolean;
  readonly validator: StreamValidator;
}

export interface PullFilesResult {
  readonly files: readonly PullFile[];
  readonly complete: boolean;
  readonly notModified: boolean;
  readonly validator: StreamValidator;
}

export interface OpenPullsResult {
  readonly pulls: readonly PullSummary[];
  readonly complete: boolean;
  readonly notModified: boolean;
  readonly validator: StreamValidator;
}

export interface UserTeamsResult {
  readonly teams: readonly string[];
  readonly complete: boolean;
}

function isFatalGitHubError(error: unknown): boolean {
  return (
    error instanceof GitHubError &&
    (error.code === "unauthenticated" ||
      error.code === "rate_limited" ||
      error.code === "governor_blocked")
  );
}

const ERROR_BODY_MAX_BYTES = 4096;
const ERROR_BODY_TIMEOUT_MS = 100;
export const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function readResponseTextWithSignal(
  response: Response,
  signal: AbortSignal,
  maxBytes = 10_000_000,
): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let completed = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted) throw new Error("aborted");
      if (chunk.done) break;
      if (chunk.value !== undefined) {
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) throw new Error("response body too large");
        text += decoder.decode(chunk.value, { stream: true });
      }
    }
    text += decoder.decode();
    completed = true;
    return text;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!completed) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
  }
}

async function readErrorBodyBriefly(response: Response): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ERROR_BODY_TIMEOUT_MS);
  });
  const decoder = new TextDecoder();
  let text = "";
  let bytesRead = 0;
  let timedOut = false;
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk === "timeout") {
        timedOut = true;
        break;
      }
      if (chunk.done) break;
      const value = chunk.value;
      if (value.byteLength === 0) continue;
      const remaining = ERROR_BODY_MAX_BYTES - bytesRead;
      if (remaining <= 0) break;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytesRead += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
      if (bytesRead >= ERROR_BODY_MAX_BYTES) break;
    }
    if (!timedOut) text += decoder.decode();
    return text;
  } catch {
    return text;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      await reader.cancel();
    } catch {
      // Stream cancellation is best-effort after an HTTP error response.
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
  }
}

async function readResponseTail(response: Response, maxChars: number, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return (await readResponseTextWithSignal(response, signal)).slice(-maxChars);
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let tail = "";
  let bytes = 0;
  let completed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new Error("aborted");
      if (done) break;
      if (value !== undefined) {
        bytes += value.byteLength;
        if (bytes > 5_000_000) throw new Error("response body too large");
        tail += decoder.decode(value, { stream: true });
        if (tail.length > maxChars * 2) tail = tail.slice(-maxChars);
      }
    }
    tail += decoder.decode();
    completed = true;
    return tail.slice(-maxChars);
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!completed) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
  }
}

function writeResponseId(data: Record<string, unknown>, operation: string): string {
  const id = data.id;
  if (typeof id === "string") {
    const trimmed = id.trim();
    if (trimmed.length > 0) return trimmed;
  } else if (typeof id === "number" && Number.isFinite(id)) {
    return String(id);
  }
  throw new GitHubError("network_unknown", `${operation} response did not include an id`);
}

export class GitHubClient {
  readonly token: string;
  readonly baseUrl: string;
  readonly graphqlUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly governor: GitHubRequestGovernor;
  private readonly logger: Logger;
  private readonly timeoutMs: number;

  constructor(options: {
    readonly token: string;
    readonly fetchImpl?: FetchLike;
    readonly governor?: GitHubRequestGovernor;
    readonly baseUrl?: string;
    readonly logger?: Logger;
    readonly timeoutMs?: number;
  }) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.governor = options.governor ?? new GitHubRequestGovernor();
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
    this.graphqlUrl = options.baseUrl === undefined ? "https://api.github.com/graphql" : `${options.baseUrl}/graphql`;
    this.logger = (options.logger ?? NOOP_LOGGER).child({ scope: "github" });
    this.timeoutMs = options.timeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS;
  }

  private resourceFor(path: string): string {
    const lower = path.toLowerCase();
    if (lower.includes("/search/")) return "search";
    if (lower.includes("/graphql")) return "graphql";
    return "core";
  }

  private async requestRaw(
    method: string,
    path: string,
    options: {
      readonly body?: unknown;
      readonly priority?: RequestPriority;
      readonly resource?: string;
      readonly endpoint?: string;
      readonly absoluteUrl?: string;
      readonly conditional?: ConditionalObservation;
      readonly rawText?: boolean;
      readonly rawTextLimit?: number;
    } = {},
  ): Promise<{ readonly status: number; readonly headers: Headers; readonly data: unknown; readonly notModified: boolean }> {
    const priority = options.priority ?? (method === "GET" ? "review" : "write");
    const resource = options.resource ?? this.resourceFor(path);
    const endpoint = options.endpoint ?? path;
    const url = options.absoluteUrl ?? `${this.baseUrl}${path}`;
    const governorRequest = {
      credential: "github",
      resource,
      endpoint,
      priority,
    };
    try {
      this.governor.beforeRequest(governorRequest);
    } catch (error) {
      if (error instanceof GovernorBlockedError) {
        throw new GitHubError("governor_blocked", error.reason, {
          retryAfterSeconds: Math.max(0, Math.ceil((error.retryAt - Date.now()) / 1000)),
        });
      }
      throw error;
    }
    const conditionalAllowed =
      options.conditional !== undefined && conditionalRequestAllowed(options.conditional);
    const conditionalHeaders: Record<string, string> = {};
    if (conditionalAllowed && options.conditional !== undefined) {
      if (options.conditional.etag !== undefined && options.conditional.etag.length > 0) {
        conditionalHeaders["If-None-Match"] = options.conditional.etag;
      }
      if (options.conditional.lastModified !== undefined && options.conditional.lastModified.length > 0) {
        conditionalHeaders["If-Modified-Since"] = options.conditional.lastModified;
      }
    }
    const execute = async (): Promise<{ readonly status: number; readonly headers: Headers; readonly data: unknown; readonly notModified: boolean }> => {
      const startedAt = Date.now();
      const logPath = path.split("?")[0] ?? path;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        let response: Response;
        try {
          response = await this.fetchImpl(url, {
            method,
            headers: {
              Authorization: `Bearer ${this.token}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "talking-cricket",
              ...conditionalHeaders,
            },
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
            signal: controller.signal,
          });
        } catch (error) {
          this.logger.warn("github.request_failed", {
            method,
            path: logPath,
            errorCode: "network_unknown",
            durationMs: Date.now() - startedAt,
          });
          throw new GitHubError(
            "network_unknown",
            controller.signal.aborted || isAbortError(error)
              ? "GitHub request timed out"
              : "GitHub request failed before a response",
          );
        }
        this.logger.debug("github.request", {
          method,
          path: logPath,
          status: response.status,
          durationMs: Date.now() - startedAt,
        });
        this.governor.observeHeaders(governorRequest, response.headers);
        if (response.status === 304) {
          if (interpretConditionalStatus(304, options.conditional) !== "unchanged_allowed") {
            await response.body?.cancel().catch(() => undefined);
            throw new GitHubError("network_unknown", "GitHub returned 304 without cached prior data");
          }
          return { status: 304, headers: response.headers, data: null, notModified: true };
        }
        if (!response.ok) {
          this.logger.warn("github.request_failed", {
            method,
            path: logPath,
            status: response.status,
            durationMs: Date.now() - startedAt,
          });
          const retryAfterText = response.headers.get("retry-after");
          let retryAfter: number | undefined;
          if (retryAfterText !== null && retryAfterText.trim() !== "") {
            const trimmed = retryAfterText.trim();
            const seconds = Number(trimmed);
            if (Number.isFinite(seconds) && seconds >= 0) {
              retryAfter = Math.min(86_400, seconds);
            } else {
              const dateMs = Date.parse(trimmed);
              if (Number.isFinite(dateMs)) {
                retryAfter = Math.min(86_400, Math.max(0, Math.ceil((dateMs - Date.now()) / 1000)));
              }
            }
          }
          const remainingText = response.headers.get("x-ratelimit-remaining");
          let rateLimitBody = false;
          if (
            response.status === 403 &&
            retryAfter === undefined &&
            remainingText !== "0"
          ) {
            const bodyText = await readErrorBodyBriefly(response);
            rateLimitBody = /rate limit|secondary rate|abuse detection/i.test(bodyText);
          } else {
            await response.body?.cancel().catch(() => undefined);
          }
          const isRate =
            response.status === 429 ||
            (response.status === 403 &&
              (retryAfter !== undefined || remainingText === "0" || rateLimitBody));
          if (isRate) {
            this.governor.observeRateLimit("github", resource, retryAfter ?? 60, "rate_limited");
            throw new GitHubError("rate_limited", `GitHub rate limit ${response.status}`, {
              status: response.status,
              ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
            });
          }
          if (response.status === 401) {
            throw new GitHubError("unauthenticated", "GitHub credential rejected", { status: 401 });
          }
          if (response.status === 403) {
            throw new GitHubError("permission_denied", "GitHub permission denied", { status: 403 });
          }
          if (response.status === 404) {
            throw new GitHubError("not_found", "GitHub resource not found or inaccessible", { status: 404 });
          }
          if (response.status === 422) {
            throw new GitHubError("validation_failed", "GitHub validation failed", { status: 422 });
          }
          throw new GitHubError("network_unknown", `GitHub HTTP ${response.status}`, {
            status: response.status,
          });
        }
        if (response.status === 204) {
          return { status: 204, headers: response.headers, data: null, notModified: false };
        }
        if (options.rawText === true) {
          const data =
            options.rawTextLimit === undefined
              ? await readResponseTextWithSignal(response, controller.signal)
              : await readResponseTail(response, options.rawTextLimit, controller.signal);
          return { status: response.status, headers: response.headers, data, notModified: false };
        }
        const text = await readResponseTextWithSignal(response, controller.signal);
        if (text.trim().length === 0) {
          return { status: response.status, headers: response.headers, data: null, notModified: false };
        }
        try {
          return {
            status: response.status,
            headers: response.headers,
            data: JSON.parse(text) as unknown,
            notModified: false,
          };
        } catch {
          throw new GitHubError("network_unknown", "GitHub returned invalid JSON");
        }
      } catch (error) {
        if (error instanceof GitHubError) throw error;
        if (controller.signal.aborted || isAbortError(error)) {
          this.logger.warn("github.request_failed", {
            method,
            path: logPath,
            errorCode: "network_unknown",
            durationMs: Date.now() - startedAt,
          });
          throw new GitHubError("network_unknown", "GitHub request timed out");
        }
        throw new GitHubError("network_unknown", "GitHub response read failed");
      } finally {
        clearTimeout(timer);
      }
    };
    if (method === "GET") {
      const readMode = options.rawText === true ? `raw:${options.rawTextLimit ?? "all"}` : "json";
      const key = `${method}:${url}:${priority}:${readMode}:${conditionalHeaders["If-None-Match"] ?? ""}:${conditionalHeaders["If-Modified-Since"] ?? ""}`;
      return await this.governor.singleFlight(key, execute);
    }
    return await execute();
  }

  private async request(
    method: string,
    path: string,
    options: {
      readonly body?: unknown;
      readonly priority?: RequestPriority;
      readonly resource?: string;
      readonly endpoint?: string;
      readonly absoluteUrl?: string;
    } = {},
  ): Promise<unknown> {
    return (await this.requestRaw(method, path, options)).data;
  }

  async getAuthenticatedUser(priority: RequestPriority = "review"): Promise<GitHubUser> {
    const data = asRecord(await this.request("GET", "/user", { priority }));
    const id = data.id;
    const login = data.login;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      typeof login !== "string" ||
      login.trim().length === 0
    ) {
      throw new GitHubError("network_unknown", "GitHub /user response was incomplete");
    }
    return { id, login, principal: `${id}:${login}` };
  }

  async getPull(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
  ): Promise<Record<string, unknown>> {
    return asRecord(await this.request("GET", `/repos/${owner}/${repo}/pulls/${number}`, { priority }));
  }

  async listOpenPulls(
    owner: string,
    repo: string,
    prior?: StreamPrior<readonly PullSummary[]>,
    priority: RequestPriority = "poll",
  ): Promise<OpenPullsResult> {
    const path = `/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=1`;
    const conditional = priorConditional(prior);
    const first = await this.requestRaw("GET", path, { priority, ...(conditional === undefined ? {} : { conditional }) });
    if (first.notModified) {
      if (prior?.cached === undefined) {
        throw new GitHubError("network_unknown", "GitHub returned 304 without cached pull data");
      }
      return {
        pulls: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const pulls: PullSummary[] = [];
    let complete = true;
    let singlePage = true;
    let pageData: readonly unknown[] | undefined = Array.isArray(first.data)
      ? first.data
      : undefined;
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        singlePage = false;
        const data = await this.request("GET", `/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}`, {
          priority,
        });
        pageData = Array.isArray(data) ? data : undefined;
      }
      if (pageData === undefined) {
        complete = false;
        break;
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          complete = false;
          continue;
        }
        pulls.push(pullSummaryFromRecord(owner, repo, item as Record<string, unknown>));
      }
      if (pageData.length < 100) break;
      if (page === 30) complete = false;
    }
    return {
      pulls,
      complete,
      notModified: false,
      validator: validatorFromHeaders(singlePage ? first.headers : undefined, complete, `pulls:${pulls.length}`),
    };
  }

  async listPullFiles(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
    prior?: StreamPrior<readonly PullFile[]>,
  ): Promise<PullFilesResult> {
    const path = `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=1`;
    const conditional = priorConditional(prior);
    const first = await this.requestRaw("GET", path, { priority, ...(conditional === undefined ? {} : { conditional }) });
    if (first.notModified) {
      if (prior?.cached === undefined) {
        throw new GitHubError("network_unknown", "GitHub returned 304 without cached file data");
      }
      return {
        files: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const files: PullFile[] = [];
    let complete = true;
    let singlePage = true;
    let pageData: readonly unknown[] | undefined = Array.isArray(first.data)
      ? first.data
      : undefined;
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        singlePage = false;
        const data = await this.request("GET", `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`, {
          priority,
        });
        pageData = Array.isArray(data) ? data : undefined;
      }
      if (pageData === undefined) {
        complete = false;
        break;
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          complete = false;
          continue;
        }
        const record = item as Record<string, unknown>;
        if (
          typeof record.filename !== "string" ||
          record.filename.trim().length === 0 ||
          typeof record.status !== "string" ||
          record.status.trim().length === 0 ||
          typeof record.additions !== "number" ||
          typeof record.deletions !== "number" ||
          typeof record.changes !== "number"
        ) {
          complete = false;
          continue;
        }
        files.push({
          filename: record.filename,
          status: record.status,
          additions: record.additions,
          deletions: record.deletions,
          changes: record.changes,
          ...(typeof record.patch === "string" ? { patch: record.patch } : {}),
        });
      }
      if (pageData.length < 100) break;
      if (files.length >= 3000 || page === 30) {
        complete = false;
        break;
      }
    }
    return {
      files,
      complete,
      notModified: false,
      validator: validatorFromHeaders(singlePage ? first.headers : undefined, complete, `files:${files.length}`),
    };
  }

  async listIssueComments(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
    prior?: StreamPrior<readonly DiscussionItem[]>,
  ): Promise<DiscussionStreamResult> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/issues/${number}/comments`,
      priority,
      prior,
    );
  }

  async listReviewComments(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
    prior?: StreamPrior<readonly DiscussionItem[]>,
  ): Promise<DiscussionStreamResult> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/pulls/${number}/comments`,
      priority,
      prior,
    );
  }

  async listReviews(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
    prior?: StreamPrior<readonly DiscussionItem[]>,
  ): Promise<DiscussionStreamResult> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/pulls/${number}/reviews`,
      priority,
      prior,
    );
  }

  private async paginatedDiscussion(
    path: string,
    priority: RequestPriority,
    prior?: StreamPrior<readonly DiscussionItem[]>,
  ): Promise<DiscussionStreamResult> {
    const firstPath = `${path}?per_page=100&page=1`;
    const conditional = priorConditional(prior);
    const first = await this.requestRaw("GET", firstPath, { priority, ...(conditional === undefined ? {} : { conditional }) });
    if (first.notModified) {
      if (prior?.cached === undefined) {
        throw new GitHubError("network_unknown", "GitHub returned 304 without cached discussion data");
      }
      return {
        items: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const items: DiscussionItem[] = [];
    let complete = true;
    let singlePage = true;
    let pageData: readonly unknown[] | undefined = Array.isArray(first.data)
      ? first.data
      : undefined;
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        singlePage = false;
        const data = await this.request("GET", `${path}?per_page=100&page=${page}`, { priority });
        pageData = Array.isArray(data) ? data : undefined;
      }
      if (pageData === undefined) {
        complete = false;
        break;
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          complete = false;
          continue;
        }
        const record = item as Record<string, unknown>;
        const user = asRecord(record.user);
        const id =
          typeof record.id === "number" || typeof record.id === "string"
            ? String(record.id)
            : "";
        if (
          id.length === 0 ||
          typeof user.login !== "string" ||
          user.login.trim().length === 0 ||
          typeof record.body !== "string"
        ) {
          complete = false;
          continue;
        }
        items.push({
          id,
          author: user.login,
          body: record.body,
          ...(typeof record.created_at === "string" ? { createdAt: record.created_at } : {}),
          ...(typeof record.updated_at === "string" ? { updatedAt: record.updated_at } : {}),
          ...(typeof record.in_reply_to_id === "string" ||
            typeof record.in_reply_to_id === "number"
            ? { inReplyToId: String(record.in_reply_to_id) }
            : {}),
        });
      }
      if (pageData.length < 100) break;
      if (page === 30) {
        complete = false;
        break;
      }
    }
    return {
      items,
      complete,
      notModified: false,
      validator: validatorFromHeaders(singlePage ? first.headers : undefined, complete, `discussion:${items.length}`),
    };
  }

  async listUserTeams(): Promise<UserTeamsResult> {
    const slugs: string[] = [];
    let complete = true;
    for (let page = 1; page <= 20; page += 1) {
      const data = await this.request("GET", `/user/teams?per_page=100&page=${page}`, { priority: "poll" });
      if (!Array.isArray(data)) return { teams: slugs, complete: false };
      for (const item of data) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          complete = false;
          continue;
        }
        const record = item as Record<string, unknown>;
        if (typeof record.slug !== "string" || record.slug.trim().length === 0) {
          complete = false;
          continue;
        }
        const org = asRecord(record.organization).login;
        slugs.push(typeof org === "string" && org.trim().length > 0 ? `${org}/${record.slug}` : record.slug);
      }
      if (data.length < 100) return { teams: slugs, complete: true };
      if (page === 20) complete = false;
    }
    return { teams: slugs, complete };
  }

  async createReview(
    owner: string,
    repo: string,
    number: number,
    input: {
      readonly commitId: string;
      readonly event: "COMMENT" | "APPROVE";
      readonly body: string;
      readonly comments: readonly InlineDraft[];
    },
  ): Promise<{ readonly id: string }> {
    const data = asRecord(
      await this.request("POST", `/repos/${owner}/${repo}/pulls/${number}/reviews`, {
        body: {
          commit_id: input.commitId,
          event: input.event,
          body: input.body,
          comments: input.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: comment.side,
            body: comment.body,
          })),
        },
      }),
    );
    return { id: writeResponseId(data, "createReview") };
  }

  async createIssueComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
  ): Promise<{ readonly id: string }> {
    const data = asRecord(
      await this.request("POST", `/repos/${owner}/${repo}/issues/${number}/comments`, { body: { body } }),
    );
    return { id: writeResponseId(data, "createIssueComment") };
  }

  async replyToReviewComment(
    owner: string,
    repo: string,
    number: number,
    commentId: string,
    body: string,
  ): Promise<{ readonly id: string }> {
    if (!isValidCommentId(commentId)) {
      throw new GitHubError("validation_failed", "commentId must be a positive integer");
    }
    const data = asRecord(
      await this.request(
        "POST",
        `/repos/${owner}/${repo}/pulls/${number}/comments/${encodeURIComponent(commentId)}/replies`,
        { body: { body } },
      ),
    );
    return { id: writeResponseId(data, "replyToReviewComment") };
  }

  async resolveThread(threadNodeId: string, resolve: boolean): Promise<{ readonly id: string }> {
    const mutationName = resolve ? "resolveReviewThread" : "unresolveReviewThread";
    const mutation = resolve
      ? "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id}}}"
      : "mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id}}}";
    const data = asRecord(
      await this.request("POST", "", {
        resource: "graphql",
        endpoint: "/graphql",
        absoluteUrl: this.graphqlUrl,
        body: { query: mutation, variables: { threadId: threadNodeId } },
      }),
    );
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const first = asRecord(data.errors[0]);
      const type = typeof first.type === "string" ? first.type : "";
      const code =
        type === "NOT_FOUND"
          ? "not_found"
          : type === "FORBIDDEN"
            ? "permission_denied"
            : "validation_failed";
      const message = typeof first.message === "string" ? first.message : "GraphQL mutation failed";
      throw new GitHubError(code, message);
    }
    const result = asRecord(asRecord(asRecord(asRecord(data.data)[mutationName]).thread));
    const id = result.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new GitHubError("validation_failed", `${mutationName} returned no thread id`);
    }
    return { id };
  }

  async searchMarker(
    owner: string,
    repo: string,
    number: number,
    marker: string,
  ): Promise<readonly MarkerMatch[]> {
    if (!isValidIntentMarker(marker)) return [];
    const matches: MarkerMatch[] = [];
    const reviews = await this.listReviews(owner, repo, number);
    for (const item of reviews.items) {
      if (item.body.trimEnd().endsWith(marker)) matches.push({ type: "review", id: item.id, body: item.body });
    }
    const issueComments = await this.listIssueComments(owner, repo, number);
    for (const item of issueComments.items) {
      if (item.body.trimEnd().endsWith(marker)) {
        matches.push({ type: "issue_comment", id: item.id, body: item.body });
      }
    }
    const reviewComments = await this.listReviewComments(owner, repo, number);
    for (const item of reviewComments.items) {
      if (item.body.trimEnd().endsWith(marker)) {
        matches.push({ type: "review_comment", id: item.id, body: item.body });
      }
    }
    if (!reviews.complete || !issueComments.complete || !reviewComments.complete) {
      throw new GitHubError("network_unknown", "marker search could not read complete discussion history");
    }
    return matches;
  }

  async listCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    priority: RequestPriority = "review",
  ): Promise<{
    readonly checkRuns: readonly Record<string, unknown>[];
    readonly complete: boolean;
    readonly totalCount?: number;
  }> {
    const checkRuns: Record<string, unknown>[] = [];
    let complete = true;
    let expectedTotal: number | undefined;
    for (let page = 1; page <= 20; page += 1) {
      const data = asRecord(
        await this.request(
          "GET",
          `/repos/${owner}/${repo}/commits/${ref}/check-runs?per_page=100&page=${page}`,
          { priority },
        ),
      );
      if (!Array.isArray(data.check_runs)) {
        return {
          checkRuns,
          complete: false,
          ...(expectedTotal === undefined ? {} : { totalCount: expectedTotal }),
        };
      }
      const runs = data.check_runs;
      for (const run of runs) {
        if (typeof run === "object" && run !== null && !Array.isArray(run)) {
          checkRuns.push(run as Record<string, unknown>);
        } else {
          complete = false;
        }
      }
      const totalCount = typeof data.total_count === "number" ? data.total_count : undefined;
      if (totalCount !== undefined) expectedTotal = totalCount;
      if (runs.length < 100) break;
      if (expectedTotal !== undefined && checkRuns.length >= expectedTotal) break;
      if (page === 20) complete = false;
    }
    if (expectedTotal !== undefined && checkRuns.length < expectedTotal) complete = false;
    return {
      checkRuns,
      complete,
      ...(expectedTotal === undefined ? {} : { totalCount: expectedTotal }),
    };
  }

  private async fetchCheckRunAnnotations(
    owner: string,
    repo: string,
    checkRunId: string,
    priority: RequestPriority,
  ): Promise<{
    readonly annotations: readonly CheckAnnotationEvidence[];
    readonly fetchedCount: number;
  }> {
    const data = await this.request(
      "GET",
      `/repos/${owner}/${repo}/check-runs/${checkRunId}/annotations?per_page=100`,
      { priority },
    );
    if (!Array.isArray(data)) return { annotations: [], fetchedCount: 0 };
    const annotations: CheckAnnotationEvidence[] = [];
    for (const item of data) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      annotations.push({
        ...(typeof record.path === "string" ? { path: record.path } : {}),
        ...(typeof record.start_line === "number" ? { startLine: record.start_line } : {}),
        ...(typeof record.annotation_level === "string"
          ? { annotationLevel: record.annotation_level }
          : {}),
        ...(typeof record.title === "string" ? { title: record.title } : {}),
        message: String(record.message ?? ""),
      });
    }
    return { annotations: annotations.slice(0, 50), fetchedCount: annotations.length };
  }

  async listCheckRunAnnotations(
    owner: string,
    repo: string,
    checkRunId: string,
    priority: RequestPriority = "review",
  ): Promise<readonly CheckAnnotationEvidence[]> {
    const result = await this.fetchCheckRunAnnotations(owner, repo, checkRunId, priority);
    return result.annotations;
  }

  async listCommitStatuses(
    owner: string,
    repo: string,
    ref: string,
    priority: RequestPriority = "review",
  ): Promise<{ readonly statuses: readonly CommitStatusEvidence[]; readonly complete: boolean }> {
    const statuses: CommitStatusEvidence[] = [];
    let complete = true;
    let expectedTotal: number | undefined;
    for (let page = 1; page <= 10; page += 1) {
      const data = asRecord(
        await this.request(
          "GET",
          `/repos/${owner}/${repo}/commits/${ref}/status?per_page=100&page=${page}`,
          { priority },
        ),
      );
      const items = Array.isArray(data.statuses) ? data.statuses : null;
      if (items === null) return { statuses, complete: false };
      for (const item of items) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          complete = false;
          continue;
        }
        const record = item as Record<string, unknown>;
        if (
          typeof record.context !== "string" ||
          record.context.trim().length === 0 ||
          typeof record.state !== "string" ||
          record.state.trim().length === 0
        ) {
          complete = false;
          continue;
        }
        statuses.push({
          context: record.context,
          state: record.state,
          ...(typeof record.description === "string" ? { description: record.description } : {}),
          ...(typeof record.target_url === "string" ? { targetUrl: record.target_url } : {}),
        });
      }
      const totalCount = typeof data.total_count === "number" ? data.total_count : undefined;
      if (totalCount !== undefined) expectedTotal = totalCount;
      if (items.length < 100) break;
      if (expectedTotal !== undefined && statuses.length >= expectedTotal) break;
      if (page === 10) complete = false;
    }
    if (expectedTotal !== undefined && statuses.length < expectedTotal) complete = false;
    return { statuses, complete };
  }

  async getJobLogExcerpt(
    owner: string,
    repo: string,
    jobId: string,
    priority: RequestPriority = "review",
  ): Promise<CheckRunLog> {
    try {
      const response = await this.requestRaw(
        "GET",
        `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
        { rawText: true, rawTextLimit: 1_000_000, priority },
      );
      const text = typeof response.data === "string" ? response.data : "";
      if (text.trim().length === 0) return { status: "unavailable", error: "empty_log" };
      return { status: "available", excerpt: summarizeJobLog(text) };
    } catch (error) {
      if (isFatalGitHubError(error)) throw error;
      return {
        status: "unavailable",
        error: error instanceof GitHubError ? error.code : "network_error",
      };
    }
  }

  async fetchCIEvidence(
    owner: string,
    repo: string,
    headSha: string,
    priority: RequestPriority = "review",
  ): Promise<CIEvidence> {
    try {
      const checksResult = await this.listCheckRuns(owner, repo, headSha, priority);
      const statusResult = await this.listCommitStatuses(owner, repo, headSha, priority);
      let passed = 0;
      let failed = 0;
      let cancelled = 0;
      let pending = 0;
      let skipped = 0;
      const relevant: CheckRunEvidence[] = [];
      let logBudget = 4;
      for (const raw of checksResult.checkRuns) {
        const conclusion = typeof raw.conclusion === "string" ? raw.conclusion : null;
        const status = String(raw.status ?? "");
        if (conclusion === "success") {
          passed += 1;
          continue;
        }
        if (conclusion === "neutral" || conclusion === "skipped") skipped += 1;
        else if (status !== "completed" || conclusion === null) pending += 1;
        else if (conclusion === "cancelled") cancelled += 1;
        else failed += 1;
        const id = String(raw.id ?? "");
        const detailsUrl = typeof raw.details_url === "string" ? raw.details_url : undefined;
        const jobId = detailsUrl === undefined ? undefined : /\/actions\/runs\/\d+\/job\/(\d+)/.exec(detailsUrl)?.[1];
        const output = asRecord(raw.output);
        let annotations: readonly CheckAnnotationEvidence[] = [];
        let fetchedAnnotationCount = 0;
        let annotationError: string | undefined;
        const annotationCount =
          typeof output.annotations_count === "number" ? output.annotations_count : 0;
        if (annotationCount > 0) {
          try {
            const annotationResult = await this.fetchCheckRunAnnotations(
              owner,
              repo,
              id,
              priority,
            );
            annotations = annotationResult.annotations;
            fetchedAnnotationCount = annotationResult.fetchedCount;
          } catch (error) {
            if (isFatalGitHubError(error)) throw error;
            annotationError =
              error instanceof GitHubError ? error.code : "annotation_fetch_failed";
          }
        }
        const annotationsComplete =
          annotationError === undefined && fetchedAnnotationCount >= annotationCount;
        let log: CheckRunLog = { status: "not_attempted" };
        if (
          status === "completed" &&
          conclusion !== null &&
          conclusion !== "cancelled" &&
          conclusion !== "neutral" &&
          conclusion !== "skipped" &&
          jobId !== undefined &&
          logBudget > 0
        ) {
          logBudget -= 1;
          log = await this.getJobLogExcerpt(owner, repo, jobId, priority);
        }
        relevant.push({
          id,
          name: String(raw.name ?? "check"),
          status,
          conclusion,
          ...(typeof output.title === "string" && output.title.length > 0 ? { title: output.title } : {}),
          ...(typeof output.summary === "string" && output.summary.length > 0 ? { summary: output.summary.slice(0, 3000) } : {}),
          ...(typeof output.text === "string" && output.text.length > 0 ? { text: output.text.slice(0, 3000) } : {}),
          ...(detailsUrl === undefined ? {} : { detailsUrl }),
          ...(typeof raw.html_url === "string" ? { htmlUrl: raw.html_url } : {}),
          annotations,
          annotationsComplete,
          ...(annotationError === undefined ? {} : { annotationError }),
          log,
        });
      }
      return {
        status: "available",
        totalCount: checksResult.totalCount ?? checksResult.checkRuns.length,
        passedCount: passed,
        failedCount: failed,
        cancelledCount: cancelled,
        pendingCount: pending,
        skippedCount: skipped,
        checkRuns: relevant,
        statuses: statusResult.statuses,
        complete: checksResult.complete,
        statusesComplete: statusResult.complete,
      };
    } catch (error) {
      if (isFatalGitHubError(error)) throw error;
      const code =
        error instanceof GitHubError
          ? error.code
          : error instanceof Error && "code" in error
            ? String((error as { code?: unknown }).code)
            : "ci_fetch_failed";
      return { status: "unavailable", error: code };
    }
  }

  async fetchEvidence(
    owner: string,
    repo: string,
    number: number,
    prior?: EvidencePrior,
    options?: { readonly includeCI?: boolean; readonly priority?: RequestPriority },
  ): Promise<PullEvidence> {
    // Polling callers omit includeCI/priority; review callers include CI evidence.
    return await fetchEvidence(this, owner, repo, number, prior, options);
  }
}

function priorConditional<T>(
  prior: StreamPrior<T> | undefined,
): ConditionalObservation | undefined {
  if (prior === undefined || !prior.complete || prior.cached === undefined) return undefined;
  return {
    complete: prior.complete,
    ...(prior.etag === undefined ? {} : { etag: prior.etag }),
    ...(prior.lastModified === undefined ? {} : { lastModified: prior.lastModified }),
    ...(prior.coverageBoundary === undefined ? {} : { coverageBoundary: prior.coverageBoundary }),
  };
}

function reusedValidator<T>(prior: StreamPrior<T>): StreamValidator {
  return {
    complete: true,
    ...(prior.etag === undefined ? {} : { etag: prior.etag }),
    ...(prior.lastModified === undefined ? {} : { lastModified: prior.lastModified }),
    coverageBoundary: prior.coverageBoundary ?? "cached",
  };
}

function validatorFromHeaders(
  headers: Headers | undefined,
  complete: boolean,
  coverageBoundary: string,
): StreamValidator {
  const etag = headers?.get("etag") ?? null;
  const lastModified = headers?.get("last-modified") ?? null;
  return {
    complete,
    ...(etag !== null && etag.length > 0 ? { etag } : {}),
    ...(lastModified !== null && lastModified.length > 0 ? { lastModified } : {}),
    coverageBoundary,
  };
}

function summarizeJobLog(text: string): string {
  const plain = stripVTControlCharacters(text).replace(/\r\n/g, "\n");
  const lines = plain.split("\n");
  const selected = new Set<number>();
  const pattern = /##\[error\]|\berror\b|failed|failure|exception|assertion|exit code [1-9]|FAILED|Error:/i;
  lines.forEach((line, index) => {
    if (!pattern.test(line)) return;
    for (let offset = -2; offset <= 2; offset += 1) {
      const target = index + offset;
      if (target >= 0 && target < lines.length) selected.add(target);
    }
  });
  const interestingIndices = [...selected].sort((a, b) => a - b);
  const chosen = new Set<number>(interestingIndices.slice(-160));
  for (let index = Math.max(0, lines.length - 40); index < lines.length; index += 1) {
    chosen.add(index);
  }
  const combined = [...chosen]
    .sort((a, b) => a - b)
    .map((index) => lines[index] ?? "")
    .join("\n")
    .trim();
  return combined.length > 12000 ? combined.slice(-12000) : combined;
}

function pullSummaryFromRecord(
  owner: string,
  repo: string,
  record: Record<string, unknown>,
): PullSummary {
  const head = asRecord(record.head);
  const base = asRecord(record.base);
  const headRepo = asRecord(head.repo);
  const baseRepo = asRecord(base.repo);
  const number = record.number;
  const user = asRecord(record.user);
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    typeof head.sha !== "string" ||
    head.sha.trim().length === 0 ||
    typeof base.sha !== "string" ||
    base.sha.trim().length === 0 ||
    typeof user.login !== "string" ||
    user.login.trim().length === 0
  ) {
    throw new GitHubError("network_unknown", "GitHub pull request response was incomplete");
  }
  const headRepoFullName =
    typeof headRepo.full_name === "string" ? headRepo.full_name : `${owner}/${repo}`;
  const baseRepoFullName =
    typeof baseRepo.full_name === "string" ? baseRepo.full_name : `${owner}/${repo}`;
  const requestedReviewers = Array.isArray(record.requested_reviewers)
    ? record.requested_reviewers
        .map((entry) => asRecord(entry).login)
        .filter((login): login is string => typeof login === "string")
    : [];
  const requestedTeams = Array.isArray(record.requested_teams)
    ? record.requested_teams
        .map((entry) => {
          const team = asRecord(entry);
          if (typeof team.slug !== "string") return undefined;
          const org = asRecord(team.organization).login;
          return typeof org === "string" && org.trim().length > 0
            ? `${org}/${team.slug}`
            : team.slug;
        })
        .filter((slug): slug is string => typeof slug === "string")
    : [];
  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    number,
    title: String(record.title ?? ""),
    body: String(record.body ?? ""),
    state: String(record.state ?? "open"),
    draft: Boolean(record.draft ?? false),
    merged: Boolean(record.merged ?? false),
    userLogin: user.login,
    baseSha: base.sha,
    headSha: head.sha,
    headRepoFullName,
    baseRepoFullName,
    requestedReviewers,
    requestedTeams,
    updatedAt: String(record.updated_at ?? ""),
  };
}

const repoSegmentPattern = /^[A-Za-z0-9_.-]+$/;

const WATCH_ACTIONS: ReadonlySet<string> = new Set([
  "comment",
  "approve",
  "reply",
  "resolve_thread",
]);

export type WatchAction = "comment" | "approve" | "reply" | "resolve_thread";

export function isWatchAction(value: unknown): value is WatchAction {
  return typeof value === "string" && WATCH_ACTIONS.has(value);
}

export function isValidRepoFullName(value: string): boolean {
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => isValidRepoSegment(part));
}

export function isValidRepoSegment(value: string): boolean {
  return (
    repoSegmentPattern.test(value) &&
    !/^\.+$/.test(value) &&
    !value.startsWith("-")
  );
}

function parseGitHubUrl(input: string, label: string): URL {
  const trimmed = input.trim();
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1];
  if (authority !== undefined && (authority.includes("@") || authority.includes(":"))) {
    throw new GitHubError("invalid_url", `only https://github.com ${label.toLowerCase()} URLs without ports or userinfo are accepted`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GitHubError("invalid_url", `${label} is not a valid URL`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new GitHubError("invalid_url", `only https://github.com ${label.toLowerCase()} URLs are accepted`);
  }
  return parsed;
}

export function parsePrUrl(url: string): ParsedPrUrl {
  const parsed = parseGitHubUrl(url, "PR URL");
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/.*)?$/.exec(parsed.pathname);
  if (match === null) {
    throw new GitHubError("invalid_url", "URL must look like https://github.com/<owner>/<repo>/pull/<number>");
  }
  const owner = match[1];
  const repo = match[2];
  const number = Number(match[3]);
  if (owner === undefined || repo === undefined || !Number.isSafeInteger(number)) {
    throw new GitHubError("invalid_url", "PR URL is incomplete");
  }
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
    throw new GitHubError("invalid_url", "PR URL owner and repository must be valid GitHub segments");
  }
  return {
    owner,
    repo,
    number,
    repoFullName: `${owner}/${repo}`,
    canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
  };
}

export interface ParsedRepoUrl {
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly canonicalUrl: string;
}

export function parseRepoUrl(input: string): ParsedRepoUrl {
  const trimmed = input.trim();
  let owner: string | undefined;
  let repo: string | undefined;
  if (repoSegmentPattern.test(trimmed.split("/")[0] ?? "") && trimmed.split("/").length === 2) {
    const parts = trimmed.split("/");
    owner = parts[0];
    repo = parts[1];
  } else {
    const parsed = parseGitHubUrl(trimmed, "Repository URL");
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/pulls)?\/?$/.exec(parsed.pathname);
    if (match === null) {
      throw new GitHubError("invalid_url", "URL must look like https://github.com/<owner>/<repo>");
    }
    owner = match[1];
    repo = match[2];
  }
  if (owner === undefined || repo === undefined) {
    throw new GitHubError("invalid_url", "Repository URL is incomplete");
  }
  if (repo.endsWith(".git")) repo = repo.slice(0, -4);
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
    throw new GitHubError("invalid_url", "Repository owner and name must be valid GitHub segments");
  }
  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    canonicalUrl: `https://github.com/${owner}/${repo}`,
  };
}

export function comparisonFingerprintFrom(parts: {
  readonly baseSha: string;
  readonly headSha: string;
  readonly files: readonly PullFile[];
}): string {
  const canonical = {
    baseSha: parts.baseSha,
    headSha: parts.headSha,
    files: parts.files.map((file) => ({
      filename: file.filename,
      status: file.status,
      patch: file.patch ?? "",
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function fetchEvidence(
  client: GitHubClient,
  owner: string,
  repo: string,
  number: number,
  prior?: EvidencePrior,
  options: { readonly includeCI?: boolean; readonly priority?: RequestPriority } = {},
): Promise<PullEvidence> {
  // Polling callers omit includeCI/priority; review callers include CI evidence.
  const priority = options.priority ?? (options.includeCI === true ? "review" : "poll");
  const pull = await client.getPull(owner, repo, number, priority);
  const summary = pullSummaryFromRecord(owner, repo, pull);
  const fileResult = await client.listPullFiles(owner, repo, number, priority, prior?.files);
  const issueComments = await client.listIssueComments(owner, repo, number, priority, prior?.issueComments);
  const reviewComments = await client.listReviewComments(owner, repo, number, priority, prior?.reviewComments);
  const reviews = await client.listReviews(owner, repo, number, priority, prior?.reviews);
  const ci =
    options.includeCI === true
      ? await client.fetchCIEvidence(owner, repo, summary.headSha, priority)
      : undefined;
  const discussionComplete =
    issueComments.complete && reviewComments.complete && reviews.complete;
  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    number: summary.number,
    title: summary.title,
    body: summary.body,
    state: summary.state,
    draft: summary.draft,
    merged: summary.merged,
    userLogin: summary.userLogin,
    baseSha: summary.baseSha,
    headSha: summary.headSha,
    // Legacy field name; the PR base SHA is stored here because no merge-base comparison is fetched.
    mergeBaseSha: summary.baseSha,
    headRepoFullName: summary.headRepoFullName,
    baseRepoFullName: summary.baseRepoFullName,
    requestedReviewers: summary.requestedReviewers,
    requestedTeams: summary.requestedTeams,
    files: fileResult.files,
    filesComplete: fileResult.complete,
    issueComments: issueComments.items,
    reviewComments: reviewComments.items,
    reviews: reviews.items,
    discussionComplete,
    comparisonFingerprint: comparisonFingerprintFrom({
      baseSha: summary.baseSha,
      headSha: summary.headSha,
      files: fileResult.files,
    }),
    fetchedAt: Date.now(),
    validators: {
      issueComments: issueComments.validator,
      reviewComments: reviewComments.validator,
      reviews: reviews.validator,
      files: fileResult.validator,
    },
    ...(ci === undefined ? {} : { ci }),
  };
}

export type ReviewerMatchState = "matched" | "not_matched" | "unevaluable";

export interface ReviewerMatch {
  readonly state: ReviewerMatchState;
  readonly reason: string;
}

export function matchRequestedReviewer(input: {
  readonly requestedReviewers: readonly string[];
  readonly requestedTeams: readonly string[];
  readonly principalLogin: string;
  readonly userTeams?: readonly string[];
  readonly teamsUnavailable?: boolean;
}): ReviewerMatch {
  const principal = input.principalLogin.toLowerCase();
  if (input.requestedReviewers.some((reviewer) => reviewer.toLowerCase() === principal)) {
    return { state: "matched", reason: "direct_request" };
  }
  if (input.requestedTeams.length === 0) {
    return { state: "not_matched", reason: "not_requested" };
  }
  if (input.teamsUnavailable === true || input.userTeams === undefined) {
    return { state: "unevaluable", reason: "team_membership_unavailable" };
  }
  const userTeams = new Set(input.userTeams.map((team) => team.toLowerCase()));
  let orgIdentityUnavailable = false;
  for (const team of input.requestedTeams) {
    const normalized = team.toLowerCase();
    if (!normalized.includes("/")) {
      orgIdentityUnavailable = true;
      continue;
    }
    if (userTeams.has(normalized)) {
      return { state: "matched", reason: `team:${team}` };
    }
  }
  for (const team of input.userTeams) {
    if (!team.includes("/")) {
      orgIdentityUnavailable = true;
      continue;
    }
  }
  if (orgIdentityUnavailable) {
    return { state: "unevaluable", reason: "team_identity_unavailable" };
  }
  return { state: "not_matched", reason: "team_not_member" };
}

export const COMMENT_ID_PATTERN = /^[1-9][0-9]*$/;

export function isValidCommentId(commentId: string): boolean {
  return COMMENT_ID_PATTERN.test(commentId);
}

export const INTENT_MARKER_PATTERN = /^<!-- talking-cricket-intent:[A-Za-z0-9_-]+ -->$/;

export function isValidIntentMarker(marker: string): boolean {
  return INTENT_MARKER_PATTERN.test(marker);
}

export const INTENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidIntentId(intentId: string): boolean {
  return INTENT_ID_PATTERN.test(intentId);
}

export function intentMarkerText(intentId: string): string {
  return `<!-- talking-cricket-intent:${intentId} -->`;
}

function hasRecordedIntentMarker(
  body: string,
  knownMarkers: ReadonlySet<string> | undefined,
): boolean {
  if (knownMarkers === undefined || knownMarkers.size === 0) return false;
  const trailingMarker = /<!-- talking-cricket-intent:[A-Za-z0-9_-]+ -->$/.exec(body.trimEnd());
  return trailingMarker !== null && knownMarkers.has(trailingMarker[0]);
}

export function externalActivityDigest(
  evidence: PullEvidence,
  posted?: PostedIds,
  knownMarkers?: ReadonlySet<string>,
): string {
  const externalItems = [
    ...evidence.issueComments.filter(
      (item) =>
        !(posted?.issueComments?.has(item.id) ?? false) &&
        !hasRecordedIntentMarker(item.body, knownMarkers),
    ),
    ...evidence.reviewComments.filter(
      (item) =>
        !(posted?.reviewComments?.has(item.id) ?? false) &&
        !hasRecordedIntentMarker(item.body, knownMarkers),
    ),
    ...evidence.reviews.filter(
      (item) =>
        !(posted?.reviews?.has(item.id) ?? false) &&
        !hasRecordedIntentMarker(item.body, knownMarkers),
    ),
  ];
  const canonical = {
    headSha: evidence.headSha,
    baseSha: evidence.baseSha,
    comparisonFingerprint: evidence.comparisonFingerprint,
    discussion: externalItems.map((item) => ({
      id: item.id,
      author: item.author,
      body: item.body,
      updatedAt: item.updatedAt ?? "",
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
