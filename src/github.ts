import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { asRecord } from "./json.ts";
import {
  GitHubRequestGovernor,
  GovernorBlockedError,
  conditionalRequestAllowed,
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

export interface UpsertObservation {
  readonly value: unknown;
  readonly complete: boolean;
  readonly etag?: string;
  readonly coverageBoundary: string;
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

function isFatalGitHubError(error: unknown): boolean {
  return (
    error instanceof GitHubError &&
    (error.code === "unauthenticated" ||
      error.code === "rate_limited" ||
      error.code === "governor_blocked")
  );
}

async function readResponseTail(response: Response, maxChars: number): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return (await response.text()).slice(-maxChars);
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        tail += decoder.decode(value, { stream: true });
        if (tail.length > maxChars * 2) tail = tail.slice(-maxChars);
      }
    }
    tail += decoder.decode();
    return tail.slice(-maxChars);
  } finally {
    reader.releaseLock();
  }
}

export class GitHubClient {
  readonly token: string;
  readonly baseUrl: string;
  readonly graphqlUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly governor: GitHubRequestGovernor;
  private readonly logger: Logger;

  constructor(options: {
    readonly token: string;
    readonly fetchImpl?: FetchLike;
    readonly governor?: GitHubRequestGovernor;
    readonly baseUrl?: string;
    readonly logger?: Logger;
  }) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.governor = options.governor ?? new GitHubRequestGovernor();
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
    this.graphqlUrl = options.baseUrl === undefined ? "https://api.github.com/graphql" : `${options.baseUrl}/graphql`;
    this.logger = (options.logger ?? NOOP_LOGGER).child({ scope: "github" });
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
        });
      } catch {
        this.logger.warn("github.request_failed", {
          method,
          path: logPath,
          errorCode: "network_unknown",
          durationMs: Date.now() - startedAt,
        });
        throw new GitHubError("network_unknown", "GitHub request failed before a response");
      }
      this.logger.debug("github.request", {
        method,
        path: logPath,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      this.governor.observeHeaders(governorRequest, response.headers);
      if (response.status === 304) {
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
        const retryAfter =
          retryAfterText !== null && Number.isFinite(Number(retryAfterText))
            ? Number(retryAfterText)
            : undefined;
        const remainingText = response.headers.get("x-ratelimit-remaining");
        const isRate =
          response.status === 429 ||
          (response.status === 403 &&
            (retryAfter !== undefined || remainingText === "0" || response.headers.has("x-ratelimit-reset")));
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
            ? await response.text()
            : await readResponseTail(response, options.rawTextLimit);
        return { status: response.status, headers: response.headers, data, notModified: false };
      }
      const text = await response.text();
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
    };
    if (method === "GET") {
      const key = `${method}:${url}:${conditionalHeaders["If-None-Match"] ?? ""}:${conditionalHeaders["If-Modified-Since"] ?? ""}`;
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

  async getAuthenticatedUser(): Promise<GitHubUser> {
    const data = asRecord(await this.request("GET", "/user"));
    const id = data.id;
    const login = data.login;
    if (typeof id !== "number" || typeof login !== "string") {
      throw new GitHubError("network_unknown", "GitHub /user response was incomplete");
    }
    return { id, login, principal: `${id}:${login}` };
  }

  async getPull(owner: string, repo: string, number: number): Promise<Record<string, unknown>> {
    return asRecord(await this.request("GET", `/repos/${owner}/${repo}/pulls/${number}`));
  }

  async listOpenPulls(
    owner: string,
    repo: string,
    prior?: StreamPrior<readonly PullSummary[]>,
  ): Promise<OpenPullsResult> {
    const path = `/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=1`;
    const conditional = priorConditional(prior);
    const first = await this.requestRaw("GET", path, { priority: "poll", ...(conditional === undefined ? {} : { conditional }) });
    if (first.notModified && prior?.cached !== undefined) {
      return {
        pulls: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const pulls: PullSummary[] = [];
    let complete = true;
    let pageData = Array.isArray(first.data) ? first.data : [];
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        const data = await this.request("GET", `/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}`, {
          priority: "poll",
        });
        pageData = Array.isArray(data) ? data : [];
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null) continue;
        pulls.push(pullSummaryFromRecord(owner, repo, item as Record<string, unknown>));
      }
      if (pageData.length < 100) break;
      if (page === 30) complete = false;
    }
    return {
      pulls,
      complete,
      notModified: false,
      validator: validatorFromHeaders(first.headers, complete, `pulls:${pulls.length}`),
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
    if (first.notModified && prior?.cached !== undefined) {
      return {
        files: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const files: PullFile[] = [];
    let complete = true;
    let pageData = Array.isArray(first.data) ? first.data : [];
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        const data = await this.request("GET", `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`, {
          priority,
        });
        pageData = Array.isArray(data) ? data : [];
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        files.push({
          filename: String(record.filename ?? ""),
          status: String(record.status ?? "modified"),
          additions: Number(record.additions ?? 0),
          deletions: Number(record.deletions ?? 0),
          changes: Number(record.changes ?? 0),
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
      validator: validatorFromHeaders(first.headers, complete, `files:${files.length}`),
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
    if (first.notModified && prior?.cached !== undefined) {
      return {
        items: prior.cached,
        complete: true,
        notModified: true,
        validator: reusedValidator(prior),
      };
    }
    const items: DiscussionItem[] = [];
    let complete = true;
    let pageData = Array.isArray(first.data) ? first.data : [];
    for (let page = 1; page <= 30; page += 1) {
      if (page > 1) {
        const data = await this.request("GET", `${path}?per_page=100&page=${page}`, { priority });
        pageData = Array.isArray(data) ? data : [];
      }
      for (const item of pageData) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const user = asRecord(record.user);
        items.push({
          id: String(record.id ?? ""),
          author: String(user.login ?? ""),
          body: String(record.body ?? ""),
          ...(typeof record.created_at === "string" ? { createdAt: record.created_at } : {}),
          ...(typeof record.updated_at === "string" ? { updatedAt: record.updated_at } : {}),
          ...(record.in_reply_to_id === undefined
            ? {}
            : { inReplyToId: String(record.in_reply_to_id) }),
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
      validator: validatorFromHeaders(first.headers, complete, `discussion:${items.length}`),
    };
  }

  async getContent(repoFullName: string, path: string, ref: string): Promise<string> {
    const encodedPath = path
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const data = asRecord(
      await this.request(
        "GET",
        `/repos/${repoFullName}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      ),
    );
    const content = data.content;
    if (typeof content === "string") {
      const encoding = data.encoding;
      if (encoding === "base64") return Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");
      return content;
    }
    throw new GitHubError("not_found", "GitHub contents response has no file content");
  }

  async listUserTeams(): Promise<readonly string[]> {
    const slugs: string[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const data = await this.request("GET", `/user/teams?per_page=100&page=${page}`, { priority: "poll" });
      if (!Array.isArray(data)) break;
      for (const item of data) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        if (typeof record.slug === "string") slugs.push(record.slug);
      }
      if (data.length < 100) break;
    }
    return slugs;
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
  ): Promise<{ readonly id: string; readonly remoteBody: string }> {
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
    return { id: String(data.id ?? ""), remoteBody: input.body };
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
    return { id: String(data.id ?? "") };
  }

  async replyToReviewComment(
    owner: string,
    repo: string,
    number: number,
    commentId: string,
    body: string,
  ): Promise<{ readonly id: string }> {
    const data = asRecord(
      await this.request(
        "POST",
        `/repos/${owner}/${repo}/pulls/${number}/comments/${commentId}/replies`,
        { body: { body } },
      ),
    );
    return { id: String(data.id ?? "") };
  }

  async resolveThread(threadNodeId: string, resolve: boolean): Promise<{ readonly id: string }> {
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
    const result = asRecord(asRecord(asRecord(asRecord(data.data).resolveReviewThread).thread));
    const id =
      typeof result.id === "string" && result.id.length > 0
        ? result.id
        : threadNodeId;
    return { id };
  }

  async searchMarker(
    owner: string,
    repo: string,
    number: number,
    marker: string,
  ): Promise<readonly MarkerMatch[]> {
    const matches: MarkerMatch[] = [];
    const reviews = await this.listReviews(owner, repo, number);
    for (const item of reviews.items) {
      if (item.body.includes(marker)) matches.push({ type: "review", id: item.id, body: item.body });
    }
    const issueComments = await this.listIssueComments(owner, repo, number);
    for (const item of issueComments.items) {
      if (item.body.includes(marker)) {
        matches.push({ type: "issue_comment", id: item.id, body: item.body });
      }
    }
    const reviewComments = await this.listReviewComments(owner, repo, number);
    for (const item of reviewComments.items) {
      if (item.body.includes(marker)) {
        matches.push({ type: "review_comment", id: item.id, body: item.body });
      }
    }
    return matches;
  }

  async listCheckRuns(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ readonly checkRuns: readonly Record<string, unknown>[]; readonly complete: boolean }> {
    const checkRuns: Record<string, unknown>[] = [];
    let complete = true;
    let expectedTotal: number | undefined;
    for (let page = 1; page <= 20; page += 1) {
      const data = asRecord(
        await this.request(
          "GET",
          `/repos/${owner}/${repo}/commits/${ref}/check-runs?per_page=100&page=${page}`,
        ),
      );
      if (!Array.isArray(data.check_runs)) return { checkRuns, complete: false };
      const runs = data.check_runs;
      for (const run of runs) {
        if (typeof run === "object" && run !== null) checkRuns.push(run as Record<string, unknown>);
      }
      const totalCount = typeof data.total_count === "number" ? data.total_count : undefined;
      if (totalCount !== undefined) expectedTotal = totalCount;
      if (runs.length < 100) break;
      if (expectedTotal !== undefined && checkRuns.length >= expectedTotal) break;
      if (page === 20) complete = false;
    }
    if (expectedTotal !== undefined && checkRuns.length < expectedTotal) complete = false;
    return { checkRuns, complete };
  }

  async listCheckRunAnnotations(
    owner: string,
    repo: string,
    checkRunId: string,
  ): Promise<readonly CheckAnnotationEvidence[]> {
    const data = await this.request(
      "GET",
      `/repos/${owner}/${repo}/check-runs/${checkRunId}/annotations?per_page=100`,
    );
    if (!Array.isArray(data)) return [];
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
    return annotations.slice(0, 50);
  }

  async listCommitStatuses(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ readonly statuses: readonly CommitStatusEvidence[]; readonly complete: boolean }> {
    const statuses: CommitStatusEvidence[] = [];
    let complete = true;
    let expectedTotal: number | undefined;
    for (let page = 1; page <= 10; page += 1) {
      const data = asRecord(
        await this.request(
          "GET",
          `/repos/${owner}/${repo}/commits/${ref}/status?per_page=100&page=${page}`,
        ),
      );
      const items = Array.isArray(data.statuses) ? data.statuses : null;
      if (items === null) return { statuses, complete: false };
      for (const item of items) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        statuses.push({
          context: String(record.context ?? ""),
          state: String(record.state ?? ""),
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

  async getJobLogExcerpt(owner: string, repo: string, jobId: string): Promise<CheckRunLog> {
    try {
      const response = await this.requestRaw(
        "GET",
        `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
        { rawText: true, rawTextLimit: 1_000_000 },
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
  ): Promise<CIEvidence> {
    try {
      const checksResult = await this.listCheckRuns(owner, repo, headSha);
      const statusResult = await this.listCommitStatuses(owner, repo, headSha);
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
        let annotationError: string | undefined;
        const annotationCount =
          typeof output.annotations_count === "number" ? output.annotations_count : 0;
        if (annotationCount > 0) {
          try {
            annotations = await this.listCheckRunAnnotations(owner, repo, id);
          } catch (error) {
            if (isFatalGitHubError(error)) throw error;
            annotationError =
              error instanceof GitHubError ? error.code : "annotation_fetch_failed";
          }
        }
        const annotationsComplete =
          annotationError === undefined && annotations.length >= annotationCount;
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
          log = await this.getJobLogExcerpt(owner, repo, jobId);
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
        totalCount: checksResult.checkRuns.length,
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
    options?: { readonly includeCI?: boolean },
  ): Promise<PullEvidence> {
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
  headers: Headers,
  complete: boolean,
  coverageBoundary: string,
): StreamValidator {
  const etag = headers.get("etag");
  const lastModified = headers.get("last-modified");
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
        .map((entry) => asRecord(entry).slug)
        .filter((slug): slug is string => typeof slug === "string")
    : [];
  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    number: Number(record.number ?? 0),
    title: String(record.title ?? ""),
    body: String(record.body ?? ""),
    state: String(record.state ?? "open"),
    draft: Boolean(record.draft ?? false),
    merged: Boolean(record.merged ?? false),
    userLogin: String(asRecord(record.user).login ?? ""),
    baseSha: String(base.sha ?? ""),
    headSha: String(head.sha ?? ""),
    headRepoFullName,
    baseRepoFullName,
    requestedReviewers,
    requestedTeams,
    updatedAt: String(record.updated_at ?? ""),
  };
}

const repoSegmentPattern = /^[A-Za-z0-9_.-]+$/;

export function isValidRepoSegment(value: string): boolean {
  return repoSegmentPattern.test(value) && value !== "." && value !== "..";
}

function parseGitHubUrl(input: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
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
  options: { readonly includeCI?: boolean } = {},
): Promise<PullEvidence> {
  const pull = await client.getPull(owner, repo, number);
  const summary = pullSummaryFromRecord(owner, repo, pull);
  const fileResult = await client.listPullFiles(owner, repo, number, "review", prior?.files);
  const issueComments = await client.listIssueComments(owner, repo, number, "review", prior?.issueComments);
  const reviewComments = await client.listReviewComments(owner, repo, number, "review", prior?.reviewComments);
  const reviews = await client.listReviews(owner, repo, number, "review", prior?.reviews);
  const ci =
    options.includeCI === true
      ? await client.fetchCIEvidence(owner, repo, summary.headSha)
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
  if (input.requestedReviewers.includes(input.principalLogin)) {
    return { state: "matched", reason: "direct_request" };
  }
  if (input.requestedTeams.length === 0) {
    return { state: "not_matched", reason: "not_requested" };
  }
  if (input.teamsUnavailable === true || input.userTeams === undefined) {
    return { state: "unevaluable", reason: "team_membership_unavailable" };
  }
  for (const team of input.requestedTeams) {
    if (input.userTeams.includes(team)) {
      return { state: "matched", reason: `team:${team}` };
    }
  }
  return { state: "not_matched", reason: "team_not_member" };
}

export function externalActivityDigest(
  evidence: PullEvidence,
  posted?: PostedIds,
): string {
  const externalItems = [
    ...evidence.issueComments.filter(
      (item) =>
        !(posted?.issueComments?.has(item.id) ?? false) &&
        !item.body.includes("<!-- talking-cricket-intent:"),
    ),
    ...evidence.reviewComments.filter(
      (item) =>
        !(posted?.reviewComments?.has(item.id) ?? false) &&
        !item.body.includes("<!-- talking-cricket-intent:"),
    ),
    ...evidence.reviews.filter(
      (item) =>
        !(posted?.reviews?.has(item.id) ?? false) &&
        !item.body.includes("<!-- talking-cricket-intent:"),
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
