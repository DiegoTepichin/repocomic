import { createHash } from "node:crypto";
import { type CachedResponse, isValidEtag, type ResponseCache } from "./cache.js";
import type { Contributor, Language, Release, RepoStats } from "./stats.js";
import { StatsError } from "./stats.js";

export type Fetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface GitHubOptions {
  token?: string | undefined;
  fetch?: Fetch;
  apiUrl?: string;
  /** Delay between retries of the 202 "statistics are being computed" response. */
  retryDelayMs?: number;
  maxStatsRetries?: number;
  /** Keep 200 responses with an ETag and revalidate them with `If-None-Match`. */
  cache?: ResponseCache;
  /** Called once per HTTP request sent to GitHub, retries included. */
  onRequest?: (event: RequestEvent) => void;
}

export interface RateLimit {
  resource: string;
  limit: number;
  remaining: number;
  used: number;
}

export interface RequestEvent {
  path: string;
  /** The status GitHub sent: 304 means a cached response was revalidated. */
  status: number;
  rateLimit: RateLimit | null;
}

export interface RequestSummary {
  total: number;
  /** 200 responses that carried a body over the network. */
  network: number;
  /** 304 responses answered from the cache. */
  revalidated: number;
  other: number;
  /** Per resource, the lowest `remaining` GitHub reported. */
  rateLimits: RateLimit[];
}

export function summarizeRequests(events: readonly RequestEvent[]): RequestSummary {
  const network = events.filter((event) => event.status === 200).length;
  const revalidated = events.filter((event) => event.status === 304).length;
  const lowest = new Map<string, RateLimit>();
  for (const { rateLimit } of events) {
    if (!rateLimit) continue;
    const seen = lowest.get(rateLimit.resource);
    if (!seen || rateLimit.remaining < seen.remaining) lowest.set(rateLimit.resource, rateLimit);
  }
  return {
    total: events.length,
    network,
    revalidated,
    other: events.length - network - revalidated,
    rateLimits: [...lowest.values()],
  };
}

/** Responses fetched with one token are only ever served back to the same token. */
export function credentialScope(token: string | undefined): string {
  if (!token) return "anonymous";
  const digest = createHash("sha256").update(`repocomic-cache:${token}`).digest("hex");
  return `token-${digest.slice(0, 32)}`;
}

const API_URL = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONTRIBUTORS = 6;
/** Bots are filtered out afterwards, so ask for more than we show. */
const CONTRIBUTORS_PAGE = 12;
const MAX_LANGUAGES = 5;

/** Accepts `owner/repo` or a github.com URL. */
export function parseRepoRef(input: string): { owner: string; name: string } {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(cleaned);
  if (!match?.[1] || !match[2]) {
    throw new StatsError(`"${input}" is not a repository; use owner/repo`);
  }
  return { owner: match[1], name: match[2] };
}

export async function fetchRepoStats(ref: string, options: GitHubOptions = {}): Promise<RepoStats> {
  const { owner, name } = parseRepoRef(ref);
  const client = new GitHubClient(options);
  const base = `/repos/${owner}/${name}`;
  const [repo, languages, contributors, weeklyCommits, latestRelease] = await Promise.all([
    client.get<RepoResponse>(base),
    client.get<Record<string, number>>(`${base}/languages`),
    client.get<ContributorResponse[]>(`${base}/contributors?per_page=${CONTRIBUTORS_PAGE}`, []),
    client.commitActivity(`${base}/stats/commit_activity`),
    client.get<ReleaseResponse | null>(`${base}/releases/latest`, null),
  ]);
  return {
    owner: repo.owner.login,
    name: repo.name,
    description: repo.description,
    url: repo.html_url,
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    openIssues: repo.open_issues_count,
    license:
      repo.license?.spdx_id && repo.license.spdx_id !== "NOASSERTION" ? repo.license.spdx_id : null,
    createdAt: repo.created_at,
    topics: repo.topics ?? [],
    languages: toLanguages(languages),
    contributors: toContributors(contributors),
    weeklyCommits,
    latestRelease: toRelease(latestRelease),
  };
}

interface RepoResponse {
  name: string;
  owner: { login: string };
  description: string | null;
  html_url: string;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  license: { spdx_id: string | null } | null;
  created_at: string;
  topics?: string[];
}

interface ContributorResponse {
  login?: string;
  contributions: number;
  avatar_url?: string;
  type?: string;
}

interface ReleaseResponse {
  tag_name?: string;
  published_at?: string | null;
}

class GitHubClient {
  private readonly fetch: Fetch;
  private readonly headers: Record<string, string>;
  private readonly apiUrl: string;
  private readonly retryDelayMs: number;
  private readonly maxStatsRetries: number;
  private readonly cache: ResponseCache | undefined;
  private readonly scope: string;
  private readonly onRequest: (event: RequestEvent) => void;

  constructor(options: GitHubOptions) {
    this.cache = options.cache;
    this.scope = credentialScope(options.token);
    this.onRequest = options.onRequest ?? (() => undefined);
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.apiUrl = options.apiUrl ?? API_URL;
    this.retryDelayMs = options.retryDelayMs ?? 1500;
    this.maxStatsRetries = options.maxStatsRetries ?? 4;
    this.headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "repocomic",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    };
  }

  /** GET a JSON resource; when `fallback` is given, a 404 (or 204) returns it instead of failing. */
  async get<T>(path: string, ...fallback: [T] | []): Promise<T> {
    const response = await this.request(path);
    if ((response.status === 404 || response.status === 204) && fallback.length === 1) {
      return fallback[0];
    }
    await this.ensureOk(response, path);
    return readJson<T>(response);
  }

  async commitActivity(path: string): Promise<number[]> {
    for (let attempt = 0; attempt <= this.maxStatsRetries; attempt += 1) {
      const response = await this.request(path);
      if (response.status === 202) {
        await sleep(this.retryDelayMs);
        continue;
      }
      if (response.status === 204) return [];
      await this.ensureOk(response, path);
      const weeks = await readJson<{ total: number }[]>(response);
      return Array.isArray(weeks) ? weeks.map((week) => week.total) : [];
    }
    return [];
  }

  /** Sends the request, conditionally when a cached copy exists, and keeps fresh 200s. */
  private async request(path: string): Promise<Response> {
    const url = `${this.apiUrl}${path}`;
    const cached = usable(await this.cache?.read(this.scope, url));
    const response = await this.send(url, cached?.etag);
    this.onRequest({ path, status: response.status, rateLimit: readRateLimit(response.headers) });
    if (response.status === 304 && cached) return Response.json(cached.body);
    if (response.status !== 200 || !this.cache) return response;
    return this.store(url, response);
  }

  private async send(url: string, etag: string | undefined): Promise<Response> {
    try {
      return await this.fetch(url, {
        headers: etag ? { ...this.headers, "If-None-Match": etag } : this.headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (exc) {
      throw new StatsError(`could not reach GitHub (${reason(exc)})`);
    }
  }

  /** Saves a 200 that has an ETag and a JSON body; the caller gets an unread copy either way. */
  private async store(url: string, response: Response): Promise<Response> {
    const etag = response.headers.get("etag");
    if (!etag || !isValidEtag(etag)) return response;
    const text = await response.text();
    const body = parseJson(text);
    if (body !== undefined) await this.cache?.write(this.scope, url, { etag, body });
    return new Response(text, { status: response.status, headers: response.headers });
  }

  private async ensureOk(response: Response, path: string): Promise<void> {
    if (response.ok) return;
    if (response.status === 404) throw new StatsError(`repository not found (${path})`);
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (remaining === "0" || response.status === 429) {
        throw new StatsError(
          "GitHub rate limit reached; set GITHUB_TOKEN to a personal access token and try again",
        );
      }
    }
    throw new StatsError(`GitHub API returned ${response.status} for ${path}`);
  }
}

/** A custom cache could return anything; an ETag that could break a header is never sent. */
function usable(entry: CachedResponse | undefined): CachedResponse | undefined {
  return entry && typeof entry.etag === "string" && isValidEtag(entry.etag) ? entry : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readRateLimit(headers: Headers): RateLimit | null {
  const [limit, remaining, used] = ["limit", "remaining", "used"].map((name) =>
    Number.parseInt(headers.get(`x-ratelimit-${name}`) ?? "", 10),
  );
  if (limit === undefined || remaining === undefined || used === undefined) return null;
  if ([limit, remaining, used].some(Number.isNaN)) return null;
  return { resource: headers.get("x-ratelimit-resource") ?? "unknown", limit, remaining, used };
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (exc) {
    throw new StatsError(`could not read the GitHub response (${reason(exc)})`);
  }
}

/** Node reports network failures as "fetch failed" and keeps the useful part in `cause`. */
function reason(exc: unknown): string {
  if (!(exc instanceof Error || exc instanceof DOMException)) return String(exc);
  return exc.cause instanceof Error && exc.cause.message ? exc.cause.message : exc.message;
}

function toLanguages(bytes: Record<string, number>): Language[] {
  const total = Object.values(bytes).reduce((sum, value) => sum + value, 0);
  if (total === 0) return [];
  return Object.entries(bytes)
    .sort(([, a], [, b]) => b - a)
    .slice(0, MAX_LANGUAGES)
    .map(([name, value]) => ({ name, share: value / total }));
}

function toContributors(contributors: ContributorResponse[]): Contributor[] {
  return contributors
    .filter((c) => c.login && c.type !== "Bot" && !c.login.endsWith("[bot]"))
    .slice(0, MAX_CONTRIBUTORS)
    .map((c) => ({
      login: c.login ?? "",
      contributions: c.contributions,
      avatarUrl: c.avatar_url ?? "",
    }));
}

function toRelease(release: ReleaseResponse | null): Release | null {
  if (!release?.tag_name) return null;
  return { tag: release.tag_name, publishedAt: release.published_at ?? "" };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
