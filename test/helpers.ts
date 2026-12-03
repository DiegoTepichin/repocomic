import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Fetch, fetchRepoStats } from "../src/github.js";
import type { RepoStats } from "../src/stats.js";

export const FIXTURES = join(import.meta.dirname, "fixtures");

const ROUTES: [RegExp, string][] = [
  [/\/stats\/commit_activity$/, "commit_activity.json"],
  [/\/releases\/latest$/, "release.json"],
  [/\/contributors\?per_page=\d+$/, "contributors.json"],
  [/\/languages$/, "languages.json"],
  [/\/repos\/[^/]+\/[^/]+$/, "repo.json"],
];

/** A fetch that answers from recorded GitHub responses in `test/fixtures/<name>/`. */
export function recordedFetch(
  name: "small" | "large",
  overrides: Record<string, Response> = {},
): Fetch {
  return async (url) => {
    for (const [suffix, response] of Object.entries(overrides)) {
      if (url.endsWith(suffix)) return response.clone();
    }
    const route = ROUTES.find(([pattern]) => pattern.test(url));
    if (!route) return new Response("not found", { status: 404 });
    return new Response(readFileSync(join(FIXTURES, name, route[1]), "utf8"), { status: 200 });
  };
}

export function loadStats(name: "small" | "large"): Promise<RepoStats> {
  const ref = name === "small" ? "DiegoTepichin/mcp-mexico" : "vercel/satori";
  return fetchRepoStats(ref, { fetch: recordedFetch(name), retryDelayMs: 0 });
}

export interface SeenRequest {
  url: string;
  ifNoneMatch: string | undefined;
  authorization: string | undefined;
}

const NULL_BODY_STATUSES = new Set([204, 304]);

/**
 * Like `recordedFetch`, but every answer carries a strong ETag and rate-limit headers, and a
 * matching `If-None-Match` gets a 304. Only 200 responses spend a unit of the simulated limit.
 */
export function etagFetch(
  name: "small" | "large",
  seen: SeenRequest[] = [],
  overrides: Record<string, Response> = {},
): Fetch {
  const base = recordedFetch(name, overrides);
  let used = 0;
  return async (url, init) => {
    const ifNoneMatch = init?.headers?.["If-None-Match"];
    seen.push({ url, ifNoneMatch, authorization: init?.headers?.Authorization });
    const recorded = await base(url, init);
    const text = await recorded.text();
    const etag = `"${createHash("sha256").update(text).digest("hex").slice(0, 16)}"`;
    const status = recorded.status === 200 && ifNoneMatch === etag ? 304 : recorded.status;
    if (status === 200) used += 1;
    const headers = new Headers({
      etag,
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": String(60 - used),
      "x-ratelimit-used": String(used),
      "x-ratelimit-resource": "core",
    });
    recorded.headers.forEach((value, key) => {
      headers.set(key, value);
    });
    return new Response(NULL_BODY_STATUSES.has(status) ? null : text, { status, headers });
  };
}
