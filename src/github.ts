import { createHash } from "node:crypto";
import {
  GitHubRequestGovernor,
  GovernorBlockedError,
  type RequestPriority,
} from "./governor.ts";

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

export class GitHubClient {
  readonly token: string;
  readonly baseUrl: string;
  readonly graphqlUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly governor: GitHubRequestGovernor;

  constructor(options: {
    readonly token: string;
    readonly fetchImpl?: FetchLike;
    readonly governor?: GitHubRequestGovernor;
    readonly baseUrl?: string;
  }) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.governor = options.governor ?? new GitHubRequestGovernor();
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
    this.graphqlUrl = options.baseUrl === undefined ? "https://api.github.com/graphql" : `${options.baseUrl}/graphql`;
  }

  private resourceFor(path: string): string {
    const lower = path.toLowerCase();
    if (lower.includes("/search/")) return "search";
    if (lower.includes("/graphql")) return "graphql";
    return "core";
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
    const execute = async (): Promise<unknown> => {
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
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
      } catch {
        throw new GitHubError("network_unknown", "GitHub request failed before a response");
      }
      this.governor.observeHeaders(governorRequest, response.headers);
      if (!response.ok) {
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
      if (response.status === 204) return null;
      const text = await response.text();
      if (text.trim().length === 0) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new GitHubError("network_unknown", "GitHub returned invalid JSON");
      }
    };
    if (method === "GET") {
      return await this.governor.singleFlight(`${method}:${url}`, execute);
    }
    return await execute();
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

  async listOpenPulls(owner: string, repo: string): Promise<{ readonly pulls: readonly PullSummary[]; readonly complete: boolean }> {
    const pulls: PullSummary[] = [];
    let complete = true;
    for (let page = 1; page <= 30; page += 1) {
      const data = await this.request(
        "GET",
        `/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}`,
        { priority: "poll" },
      );
      if (!Array.isArray(data)) break;
      for (const item of data) {
        if (typeof item !== "object" || item === null) continue;
        pulls.push(pullSummaryFromRecord(owner, repo, item as Record<string, unknown>));
      }
      if (data.length < 100) break;
      if (page === 30) complete = false;
    }
    return { pulls, complete };
  }

  async listPullFiles(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
  ): Promise<{ readonly files: readonly PullFile[]; readonly complete: boolean }> {
    const files: PullFile[] = [];
    let complete = true;
    for (let page = 1; page <= 30; page += 1) {
      const data = await this.request(
        "GET",
        `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
        { priority },
      );
      if (!Array.isArray(data)) break;
      for (const item of data) {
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
      if (data.length < 100) break;
      if (files.length >= 3000 || page === 30) {
        complete = false;
        break;
      }
    }
    return { files, complete };
  }

  async listIssueComments(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
  ): Promise<{ readonly items: readonly DiscussionItem[]; readonly complete: boolean }> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/issues/${number}/comments`,
      priority,
      "issue_comment",
    );
  }

  async listReviewComments(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
  ): Promise<{ readonly items: readonly DiscussionItem[]; readonly complete: boolean }> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/pulls/${number}/comments`,
      priority,
      "review_comment",
    );
  }

  async listReviews(
    owner: string,
    repo: string,
    number: number,
    priority: RequestPriority = "review",
  ): Promise<{ readonly items: readonly DiscussionItem[]; readonly complete: boolean }> {
    return await this.paginatedDiscussion(
      `/repos/${owner}/${repo}/pulls/${number}/reviews`,
      priority,
      "review",
    );
  }

  private async paginatedDiscussion(
    path: string,
    priority: RequestPriority,
    _kind: string,
  ): Promise<{ readonly items: readonly DiscussionItem[]; readonly complete: boolean }> {
    const items: DiscussionItem[] = [];
    let complete = true;
    for (let page = 1; page <= 30; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const data = await this.request("GET", `${path}${separator}per_page=100&page=${page}`, { priority });
      if (!Array.isArray(data)) break;
      for (const item of data) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const user = asRecordOrEmpty(record.user);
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
      if (data.length < 100) break;
      if (page === 30) complete = false;
    }
    return { items, complete };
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

  async resolveThread(threadNodeId: string, resolve: boolean): Promise<void> {
    const mutation = resolve
      ? "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id}}}"
      : "mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id}}}";
    await this.request("POST", "", {
      resource: "graphql",
      endpoint: "/graphql",
      absoluteUrl: this.graphqlUrl,
      body: { query: mutation, variables: { threadId: threadNodeId } },
    });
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

  async fetchEvidence(owner: string, repo: string, number: number): Promise<PullEvidence> {
    return await fetchEvidence(this, owner, repo, number);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asRecordOrEmpty(value: unknown): Record<string, unknown> {
  return asRecord(value);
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

export function parsePrUrl(url: string): ParsedPrUrl {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new GitHubError("invalid_url", "PR URL is not a valid URL");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.username !== "" || parsed.password !== "") {
    throw new GitHubError("invalid_url", "only https://github.com PR URLs are accepted");
  }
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
): Promise<PullEvidence> {
  const pull = await client.getPull(owner, repo, number);
  const summary = pullSummaryFromRecord(owner, repo, pull);
  const fileResult = await client.listPullFiles(owner, repo, number);
  const issueComments = await client.listIssueComments(owner, repo, number);
  const reviewComments = await client.listReviewComments(owner, repo, number);
  const reviews = await client.listReviews(owner, repo, number);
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

export function externalActivityDigest(evidence: PullEvidence): string {
  const externalItems = [
    ...evidence.issueComments,
    ...evidence.reviewComments,
    ...evidence.reviews,
  ].filter((item) => !item.body.includes("<!-- talking-cricket-intent:"));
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
