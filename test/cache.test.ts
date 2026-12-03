import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CACHE_FORMAT,
  type CachedResponse,
  DiskCache,
  MAX_ENTRY_BYTES,
  type ResponseCache,
  resolveCacheDir,
} from "../src/cache.js";
import {
  credentialScope,
  type Fetch,
  fetchRepoStats,
  type RequestEvent,
  summarizeRequests,
} from "../src/github.js";
import { etagFetch, type SeenRequest } from "./helpers.js";

const REPO = "vercel/satori";
const TOKEN = "ghp_literalTokenThatMustNeverReachTheDisk0001";
const OTHER_TOKEN = "ghp_anotherTokenForIsolationChecks0002";
const posix = process.platform !== "win32";
const notRoot = process.getuid?.() !== 0;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "repocomic-cache-"));
});

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

function storedUrls(root: string): string[] {
  return files(root).map((file) => JSON.parse(readFileSync(file, "utf8")).url as string);
}

interface RunOptions {
  cache?: DiskCache;
  token?: string;
  fetch?: Fetch;
  seen?: SeenRequest[];
  events?: RequestEvent[];
}

function run(options: RunOptions = {}) {
  const events = options.events ?? [];
  return fetchRepoStats(REPO, {
    retryDelayMs: 0,
    maxStatsRetries: 0,
    cache: options.cache ?? new DiskCache(dir),
    fetch: options.fetch ?? etagFetch("large", options.seen ?? []),
    onRequest: (event) => events.push(event),
    ...(options.token ? { token: options.token } : {}),
  });
}

describe("ETag cache", () => {
  it("stores 200 responses and revalidates them with 304 on the next run", async () => {
    const first: SeenRequest[] = [];
    const second: SeenRequest[] = [];
    const events: RequestEvent[] = [];

    const a = await run({ seen: first });
    const b = await run({ seen: second, events });

    expect(first.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    expect(second).toHaveLength(5);
    expect(second.every((request) => request.ifNoneMatch?.startsWith('"'))).toBe(true);
    expect(events.map((event) => event.status)).toEqual([304, 304, 304, 304, 304]);
    expect(b).toEqual(a);
    expect(storedUrls(dir)).toHaveLength(5);
  });

  it("replaces an entry when GitHub sends a new 200", async () => {
    await run();
    const changed = etagFetch("large", [], {
      "/languages": Response.json({ Rust: 10 }),
    });

    const stats = await run({ fetch: changed });
    const again = await run({ fetch: changed });

    expect(stats.languages).toEqual([{ name: "Rust", share: 1 }]);
    expect(again.languages).toEqual([{ name: "Rust", share: 1 }]);
  });

  it("does not store a 200 without an ETag", async () => {
    const seen: SeenRequest[] = [];
    const base = etagFetch("large");
    const noEtag: Fetch = async (url, init) => {
      const response = await base(url, init);
      return new Response(await response.text(), { status: response.status });
    };

    await run({ fetch: noEtag });
    const stored = files(dir);
    await run({ seen });

    expect(stored).toEqual([]);
    expect(seen.every((request) => request.ifNoneMatch === undefined)).toBe(true);
  });

  it("does not store a 200 whose body is not JSON", async () => {
    const broken = etagFetch("large", [], {
      "/languages": new Response("<html>", { status: 200 }),
    });

    await expect(run({ fetch: broken })).rejects.toThrow("could not read the GitHub response");
    expect(storedUrls(dir).some((url) => url.endsWith("/languages"))).toBe(false);
  });

  it.each([
    ["/stats/commit_activity", 202],
    ["/stats/commit_activity", 204],
    ["/releases/latest", 404],
    ["/contributors?per_page=12", 204],
  ])("never stores %s answered with %i", async (path, status) => {
    const fetcher = etagFetch("large", [], { [path]: new Response(null, { status }) });

    await run({ fetch: fetcher });

    expect(storedUrls(dir)).toHaveLength(4);
    expect(storedUrls(dir).some((url) => url.endsWith(path))).toBe(false);
  });

  it.each([403, 429])("never stores a %i and keeps the rate-limit message", async (status) => {
    const limited = new Response("{}", { status, headers: { "x-ratelimit-remaining": "0" } });
    const fetcher = etagFetch("large", [], { "/languages": limited });

    await expect(run({ fetch: fetcher })).rejects.toThrow(/rate limit.*GITHUB_TOKEN/);
    expect(storedUrls(dir).some((url) => url.endsWith("/languages"))).toBe(false);
  });

  it("treats a 304 without a cached body as an error, never as data", async () => {
    const always304: Fetch = async () => new Response(null, { status: 304 });

    await expect(run({ fetch: always304 })).rejects.toThrow("GitHub API returned 304");
  });
});

describe("ETag checks with any cache", () => {
  function memoryCache(entries: Map<string, CachedResponse>, writes: string[] = []): ResponseCache {
    return {
      read: async (_scope, url) => entries.get(url),
      write: async (_scope, url, entry) => {
        writes.push(entry.etag);
        entries.set(url, entry);
      },
    };
  }

  it.each(['"a"\r\nX-Injected: 1', "unquoted", ""])(
    "never sends a cached ETag like %j",
    async (etag) => {
      const entries = new Map<string, CachedResponse>();
      const seen: SeenRequest[] = [];
      for (const path of ["", "/languages"]) {
        entries.set(`https://api.github.com/repos/${REPO}${path}`, { etag, body: {} });
      }

      const stats = await fetchRepoStats(REPO, {
        retryDelayMs: 0,
        cache: memoryCache(entries),
        fetch: etagFetch("large", seen),
      });

      expect(stats.name).toBe("satori");
      expect(seen.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    },
  );

  it("does not store a 200 whose ETag could break a header", async () => {
    const writes: string[] = [];
    const base = etagFetch("large");
    const badEtag: Fetch = async (url, init) => {
      const response = await base(url, init);
      return new Response(await response.text(), { headers: { etag: "no-quotes" } });
    };

    await fetchRepoStats(REPO, {
      retryDelayMs: 0,
      cache: memoryCache(new Map(), writes),
      fetch: badEtag,
    });

    expect(writes).toEqual([]);
  });
});

describe("credential isolation", () => {
  it("never serves one token's responses to another token or to an anonymous run", async () => {
    const other: SeenRequest[] = [];
    const anonymous: SeenRequest[] = [];
    const same: SeenRequest[] = [];

    await run({ token: TOKEN });
    await run({ token: OTHER_TOKEN, seen: other });
    await run({ seen: anonymous });
    await run({ token: TOKEN, seen: same });

    expect(other.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    expect(anonymous.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    expect(same.every((request) => request.ifNoneMatch !== undefined)).toBe(true);
    expect(same.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("never writes the token to disk, in file contents or names", async () => {
    await run({ token: TOKEN });

    expect(files(dir)).toHaveLength(5);
    for (const file of files(dir)) {
      expect(file).not.toContain(TOKEN);
      expect(readFileSync(file, "latin1")).not.toContain(TOKEN);
    }
  });

  it("derives a different scope per token and none from the token's text", () => {
    expect(credentialScope(undefined)).toBe("anonymous");
    expect(credentialScope(TOKEN)).not.toBe(credentialScope(OTHER_TOKEN));
    expect(credentialScope(TOKEN)).toMatch(/^token-[0-9a-f]{32}$/);
    expect(credentialScope(TOKEN)).not.toContain(TOKEN.slice(4, 14));
  });
});

describe("damaged cache", () => {
  it.each([
    ["truncated", (text: string) => text.slice(0, text.length / 2)],
    ["empty", () => ""],
    ["not JSON", () => "{ nope"],
    ["an unexpected shape", () => JSON.stringify({ format: CACHE_FORMAT, url: 1 })],
    ["another format version", (text: string) => text.replace(/"format":\d+/, '"format":999')],
    [
      "a header-breaking ETag",
      (text: string) => text.replace(/"etag":"[^"\\]*(\\.[^"\\]*)*"/, '"etag":"\\"a\\"\\r\\nX: 1"'),
    ],
    ["an entry for another URL", (text: string) => text.replace(/"url":"[^"]*"/, '"url":"x"')],
  ])("treats a %s entry as missing, fetches again and rewrites it", async (_, damage) => {
    await run();
    for (const file of files(dir)) writeFileSync(file, damage(readFileSync(file, "utf8")));
    const seen: SeenRequest[] = [];

    const stats = await run({ seen });
    const again: SeenRequest[] = [];
    await run({ seen: again });

    expect(stats.name).toBe("satori");
    expect(seen.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    expect(again.every((request) => request.ifNoneMatch !== undefined)).toBe(true);
  });

  it("keeps working when the cache path is a file", async () => {
    const path = join(dir, "not-a-folder");
    writeFileSync(path, "x");

    const stats = await run({ cache: new DiskCache(path) });

    expect(stats.name).toBe("satori");
    expect(readFileSync(path, "utf8")).toBe("x");
  });

  it.runIf(posix && notRoot)("keeps working without a cache in a read-only folder", async () => {
    chmodSync(dir, 0o500);
    try {
      const stats = await run();

      expect(stats.name).toBe("satori");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it.runIf(posix && notRoot)("treats an unreadable folder as an empty cache", async () => {
    await run();
    chmodSync(dir, 0o000);
    try {
      const seen: SeenRequest[] = [];
      const stats = await run({ seen });

      expect(stats.name).toBe("satori");
      expect(seen.every((request) => request.ifNoneMatch === undefined)).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("DiskCache", () => {
  const scope = "anonymous";
  const url = "https://api.github.com/repos/o/n";

  it.runIf(posix)("creates private folders and files", async () => {
    const root = join(dir, "cache");
    await new DiskCache(root).write(scope, url, { etag: '"a"', body: { ok: true } });

    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, scope)).mode & 0o777).toBe(0o700);
    expect(files(root).map((file) => statSync(file).mode & 0o777)).toEqual([0o600]);
  });

  it("survives concurrent writes to the same entry", async () => {
    const cache = new DiskCache(dir);
    const bodies = Array.from({ length: 25 }, (_, i) => ({ i, pad: "x".repeat(20_000 + i) }));

    await Promise.all(bodies.map((body, i) => cache.write(scope, url, { etag: `"${i}"`, body })));
    const entry = await cache.read(scope, url);

    expect(entry).toBeDefined();
    const index = Number(entry?.etag.replaceAll('"', ""));
    expect(entry?.body).toEqual(bodies[index]);
    expect(files(dir)).toHaveLength(1);
  });

  it("survives concurrent runs sharing one cache", async () => {
    const cache = new DiskCache(dir);
    const runs = await Promise.all(Array.from({ length: 4 }, () => run({ cache })));

    expect(new Set(runs.map((stats) => JSON.stringify(stats))).size).toBe(1);
    expect(storedUrls(dir)).toHaveLength(5);
  });

  it("does not store an entry over the size limit", async () => {
    const cache = new DiskCache(dir);
    const body = "x".repeat(MAX_ENTRY_BYTES);

    await cache.write(scope, url, { etag: '"big"', body });

    expect(await cache.read(scope, url)).toBeUndefined();
    expect(files(dir)).toEqual([]);
  });

  it("ignores an oversized file on disk", async () => {
    const cache = new DiskCache(dir);
    await cache.write(scope, url, { etag: '"a"', body: 1 });
    const [file] = files(dir);
    const body = "x".repeat(MAX_ENTRY_BYTES);
    writeFileSync(file ?? "", JSON.stringify({ format: CACHE_FORMAT, url, etag: '"a"', body }));

    expect(await cache.read(scope, url)).toBeUndefined();
  });
});

describe("resolveCacheDir", () => {
  it.each([
    [{ REPOCOMIC_CACHE_DIR: "/c", XDG_CACHE_HOME: "/x", HOME: "/h" }, "/c"],
    [{ XDG_CACHE_HOME: "/x", HOME: "/h" }, join("/x", "repocomic")],
    [{ HOME: "/h" }, join("/h", ".cache", "repocomic")],
    [{ USERPROFILE: "C:\\Users\\u" }, join("C:\\Users\\u", ".cache", "repocomic")],
    [{ REPOCOMIC_CACHE_DIR: "", HOME: "/h" }, join("/h", ".cache", "repocomic")],
    [{}, undefined],
  ])("resolves %j", (env, expected) => {
    expect(resolveCacheDir(env)).toBe(expected);
  });
});

describe("request report", () => {
  it("counts network answers, revalidations and the limit left", async () => {
    const fetcher = etagFetch("large");
    const first: RequestEvent[] = [];
    const second: RequestEvent[] = [];

    await run({ fetch: fetcher, events: first });
    await run({ fetch: fetcher, events: second });

    expect(summarizeRequests(first)).toEqual({
      total: 5,
      network: 5,
      revalidated: 0,
      other: 0,
      rateLimits: [{ resource: "core", limit: 60, remaining: 55, used: 5 }],
    });
    expect(summarizeRequests(second)).toMatchObject({ total: 5, network: 0, revalidated: 5 });
    expect(summarizeRequests(second).rateLimits).toEqual([
      { resource: "core", limit: 60, remaining: 55, used: 5 },
    ]);
  });

  it("counts other statuses and reports no limit without headers", () => {
    const events: RequestEvent[] = [
      { path: "/a", status: 202, rateLimit: null },
      { path: "/b", status: 404, rateLimit: null },
      { path: "/c", status: 200, rateLimit: null },
    ];

    expect(summarizeRequests(events)).toEqual({
      total: 3,
      network: 1,
      revalidated: 0,
      other: 2,
      rateLimits: [],
    });
  });

  it("reports every request, including 202 retries", async () => {
    const events: RequestEvent[] = [];
    let calls = 0;
    const base = etagFetch("large");
    await fetchRepoStats(REPO, {
      retryDelayMs: 0,
      fetch: async (url, init) => {
        if (url.endsWith("/stats/commit_activity") && calls++ < 2) {
          return new Response(null, { status: 202 });
        }
        return base(url, init);
      },
      onRequest: (event) => events.push(event),
    });

    expect(events).toHaveLength(7);
    expect(events.filter((event) => event.status === 202)).toHaveLength(2);
  });
});
