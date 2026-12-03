# GitHub rate limit with the ETag cache, measured on 2026-12-02

Raw data: [`rate-limit-2026-12-02.json`](rate-limit-2026-12-02.json). Script: [`scripts/measure-rate-limit.mjs`](../../scripts/measure-rate-limit.mjs).

- Repository: `octocat/Hello-World`. repocomic 1.1.0 with the ETag cache, Node v26.5.0.
- Units are the change in `used` of the `core` resource of `GET /rate_limit`, read before and after each step. Two extra calls to `/rate_limit` changed it by 0 in both modes, so reading it is free.
- Three runs of `fetchRepoStats` shared one new cache folder: first with an empty cache, then twice with a warm one. Each endpoint was then probed alone: one request without conditions, then the same request with `If-None-Match` set to the ETag it returned.

## Runs

| Mode | Empty cache | Warm cache | Warm cache |
|---|---|---|---|
| Anonymous | 5 units (4 × 200, 1 × 404) | 5 units (4 × 304, 1 × 404) | 5 units (4 × 304, 1 × 404) |
| `GITHUB_TOKEN` | 4 units (4 × 200, 1 × 404) | 0 units (4 × 304, 1 × 404) | 0 units (4 × 304, 1 × 404) |

The 404 is `/releases/latest`: the repository has no releases. It has no ETag and is never cached.

## Endpoints probed alone

| Endpoint | Anonymous 200 | Anonymous 304 | Token 200 | Token 304 |
|---|---|---|---|---|
| `/repos/{owner}/{repo}` | 1 | 1 | 1 | 0 |
| `/languages` | 1 | 1 | 1 | 0 |
| `/contributors?per_page=12` | 1 | 1 | 1 | 0 |
| `/stats/commit_activity` | 1 | 1 | 1 | 0 |
| `/releases/latest` (404, no ETag) | 1 | not sent | 0 | not sent |

Every request answered on the first attempt; there was no 202 from the statistics endpoint.

## Findings

1. **With a token, a 304 was not charged.** Twelve conditional requests answered 304 (eight in the two warm runs, four in the probes) and `used` did not change. This matches GitHub's documentation for authenticated requests.
2. **Without a token, a 304 was charged one unit, like a 200.** The warm runs cost the same 5 units as the empty one. Anonymously, the cache saves downloads but not rate limit.
3. **Response headers overstate the use of authenticated 304s.** In the first warm run with the token, `x-ratelimit-used` on the 304 responses went from 35 to 38 while `/rate_limit` read 35 before and after. `--show-requests` reads these headers, so after a warm authenticated run it can show fewer units left than GitHub actually charged.
4. **The authenticated 404 cost 0 units** and its headers reported a different counter (`used` 4 in that run, while `core` was at 35). Anonymously it cost 1.

## Limits of this measurement

One repository, one machine, one run of the script per mode. The token can also be used by other programs on the same machine; that would have raised the counts, and the warm runs with the token stayed at 0.
