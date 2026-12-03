import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Bump when the entry layout changes; entries of another version are ignored. */
export const CACHE_FORMAT = 1;
export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
/** A quoted, optionally weak entity tag with no characters that could break a header. */
const ETAG_PATTERN = /^(W\/)?"[\x21\x23-\x7e]*"$/;

export interface CachedResponse {
  etag: string;
  body: unknown;
}

/**
 * Where GitHub responses are kept between runs, by credential scope and URL.
 * Implementations never throw: a failure is a miss on read and a no-op on write.
 */
export interface ResponseCache {
  read(scope: string, url: string): Promise<CachedResponse | undefined>;
  write(scope: string, url: string, entry: CachedResponse): Promise<void>;
}

export function isValidEtag(etag: string): boolean {
  return ETAG_PATTERN.test(etag);
}

/** One JSON file per URL under `<dir>/<scope>/`, written atomically and readable only by you. */
export class DiskCache implements ResponseCache {
  constructor(private readonly dir: string) {}

  async read(scope: string, url: string): Promise<CachedResponse | undefined> {
    try {
      const file = this.file(scope, url);
      if ((await stat(file)).size > MAX_ENTRY_BYTES) return undefined;
      return parseEntry(JSON.parse(await readFile(file, "utf8")), url);
    } catch {
      return undefined;
    }
  }

  async write(scope: string, url: string, entry: CachedResponse): Promise<void> {
    if (!isValidEtag(entry.etag)) return;
    const text = JSON.stringify({ format: CACHE_FORMAT, url, etag: entry.etag, body: entry.body });
    if (Buffer.byteLength(text) > MAX_ENTRY_BYTES) return;
    const file = this.file(scope, url);
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await mkdir(join(this.dir, scope), { recursive: true, mode: 0o700 });
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private file(scope: string, url: string): string {
    return join(this.dir, scope, `${createHash("sha256").update(url).digest("hex")}.json`);
  }
}

function parseEntry(value: unknown, url: string): CachedResponse | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (entry.format !== CACHE_FORMAT || entry.url !== url || !("body" in entry)) return undefined;
  if (typeof entry.etag !== "string" || !isValidEtag(entry.etag)) return undefined;
  return { etag: entry.etag, body: entry.body };
}

/** `REPOCOMIC_CACHE_DIR`, else `$XDG_CACHE_HOME/repocomic`, else `~/.cache/repocomic`. */
export function resolveCacheDir(env: Record<string, string | undefined>): string | undefined {
  if (env.REPOCOMIC_CACHE_DIR) return env.REPOCOMIC_CACHE_DIR;
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "repocomic");
  const home = env.HOME || env.USERPROFILE;
  return home ? join(home, ".cache", "repocomic") : undefined;
}
