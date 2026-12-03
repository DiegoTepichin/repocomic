#!/usr/bin/env node
// Measures how many GitHub rate-limit units repocomic spends with an empty and a warm cache, and
// whether a 304 answer to a conditional request is charged, anonymously and with GITHUB_TOKEN.
//
//   npm run build
//   GITHUB_TOKEN=$(gh auth token) node scripts/measure-rate-limit.mjs [owner/repo] [output.json]
//
// GET /rate_limit is read before and after every step; the script checks that it is free itself.
// The token is only read from the environment and is never printed or written.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DiskCache, fetchRepoStats, summarizeRequests, VERSION } from "../dist/index.js";

const API = "https://api.github.com";
const REPO = process.argv[2] ?? "octocat/Hello-World";
const OUTPUT = process.argv[3];
const RUNS = ["empty cache", "warm cache", "warm cache"];
const ENDPOINTS = [
  "",
  "/languages",
  "/contributors?per_page=12",
  "/stats/commit_activity",
  "/releases/latest",
];
const STATS_RETRIES = 6;
const STATS_DELAY_MS = 2000;

function headers(token, etag) {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "repocomic-measure",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(etag ? { "If-None-Match": etag } : {}),
  };
}

async function core(token) {
  const response = await fetch(`${API}/rate_limit`, { headers: headers(token) });
  if (!response.ok) throw new Error(`GET /rate_limit returned ${response.status}`);
  const { limit, remaining, used, reset } = (await response.json()).resources.core;
  return { limit, remaining, used, reset };
}

function spent(before, after) {
  return before.reset === after.reset ? after.used - before.used : null;
}

async function measureRateLimitEndpoint(token) {
  const first = await core(token);
  const second = await core(token);
  const third = await core(token);
  return { unitsUsedByTwoCalls: spent(first, third), samples: [first, second, third] };
}

async function measureRuns(token) {
  const cacheDir = await mkdtemp(join(tmpdir(), "repocomic-measure-"));
  const runs = [];
  try {
    for (const label of RUNS) {
      const events = [];
      const before = await core(token);
      await fetchRepoStats(REPO, {
        token,
        cache: new DiskCache(cacheDir),
        onRequest: (event) => events.push(event),
      });
      const after = await core(token);
      runs.push({
        label,
        unitsUsed: spent(before, after),
        before,
        after,
        requests: summarizeRequests(events),
        events,
      });
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
  return runs;
}

async function request(path, token, etag) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${API}/repos/${REPO}${path}`, { headers: headers(token, etag) });
    await response.arrayBuffer();
    if (response.status !== 202 || attempt === STATS_RETRIES) {
      return { status: response.status, etag: response.headers.get("etag"), attempts: attempt + 1 };
    }
    await new Promise((resolve) => setTimeout(resolve, STATS_DELAY_MS));
  }
}

async function measureEndpoint(path, token) {
  const before = await core(token);
  const plain = await request(path, token);
  const middle = await core(token);
  const conditional = plain.etag ? await request(path, token, plain.etag) : null;
  const after = await core(token);
  return {
    path: path || "/",
    unconditional: {
      status: plain.status,
      attempts: plain.attempts,
      hasEtag: plain.etag !== null,
      unitsUsed: spent(before, middle),
    },
    conditional: conditional && {
      status: conditional.status,
      attempts: conditional.attempts,
      unitsUsed: spent(middle, after),
    },
  };
}

async function measure(mode, token) {
  const rateLimitEndpoint = await measureRateLimitEndpoint(token);
  const runs = await measureRuns(token);
  const endpoints = [];
  for (const path of ENDPOINTS) endpoints.push(await measureEndpoint(path, token));
  return { mode, rateLimitEndpoint, runs, endpoints };
}

function summarize(result) {
  const lines = [`${result.mode}: /rate_limit cost ${result.rateLimitEndpoint.unitsUsedByTwoCalls}`];
  for (const run of result.runs) {
    const { network, revalidated, other } = run.requests;
    lines.push(
      `  ${run.label}: ${run.unitsUsed} unit(s); ${network} x 200, ${revalidated} x 304, ${other} other`,
    );
  }
  for (const endpoint of result.endpoints) {
    const conditional = endpoint.conditional
      ? `${endpoint.conditional.status} -> ${endpoint.conditional.unitsUsed}`
      : "no ETag, not tried";
    lines.push(
      `  ${endpoint.path}: ${endpoint.unconditional.status} -> ${endpoint.unconditional.unitsUsed}; conditional ${conditional}`,
    );
  }
  return lines.join("\n");
}

const token = process.env.GITHUB_TOKEN || undefined;
const modes = [await measure("anonymous", undefined)];
if (token) modes.push(await measure("token", token));
const report = {
  measuredAt: new Date().toISOString(),
  repo: REPO,
  repocomic: VERSION,
  node: process.version,
  method:
    "GET /rate_limit (core) before and after each step; units are the change in `used` and are " +
    "null when the window reset in between. Runs share one fresh cache folder. Endpoint probes " +
    "send one unconditional request, then the same request with If-None-Match set to its ETag.",
  modes,
};
for (const result of modes) console.log(summarize(result));
if (OUTPUT) {
  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wrote ${OUTPUT}`);
}
