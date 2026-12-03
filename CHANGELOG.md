# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- GitHub responses are cached on disk (`REPOCOMIC_CACHE_DIR`, else `$XDG_CACHE_HOME/repocomic`, else `~/.cache/repocomic`) and revalidated with `If-None-Match`; a 304 reuses the saved body. Only 200 responses with an ETag and a JSON body are stored, scoped by a hash of the token, never the token itself. Files are written atomically and, on macOS and Linux, readable only by their owner; a damaged or unwritable cache is ignored. `--no-cache` skips it.
- `--show-requests` prints to stderr how many requests were answered 200, revalidated with 304 or otherwise, and the rate limit left according to GitHub's response headers.
- Library API: `GitHubOptions.cache` and `onRequest`, `DiskCache`, `resolveCacheDir`, `summarizeRequests`.
- `scripts/measure-rate-limit.mjs` measures the rate limit spent with an empty and a warm cache. The 2026-12-02 run is in `docs/measurements/`: with a token, a warm run cost 0 units instead of 4; without one, every 304 still cost a unit.

## [1.1.0] - 2026-11-27

### Added

- `repocomic battle <repo-a> <repo-b>` writes a versus poster that scores two repositories on stars, commits in a year and forks (40 / 35 / 25).
- Library API: `fight`, `renderBattlePng`, `renderBattleSvg`.

### Changed

- Node.js 22.12 or later is required. `commander` 15 already needed it, so the earlier `>=20` was wrong.

### Fixed

- Network failures, timeouts (30 s per request) and unreadable GitHub responses print a one-line error and exit with status 1 instead of a stack trace.
- `--from-json` validates every field, including list items, and rejects a repository name that contains a path.

## [1.0.0] - 2026-10-26

First public release.

### Added

- `repocomic <owner/repo | URL>` writes a comic-book poster (1080 × 1350) or social card (1200 × 630) as PNG or SVG.
- Three themes: `classic`, `noir`, `pop`.
- Panels: masthead, cover with starburst, description bubble, heroes (contributors with avatars), powers (languages), saga (weekly commits), footer.
- `--save-json` / `--from-json` for offline rendering; `--offline` to skip avatars; `GITHUB_TOKEN` / `GH_TOKEN` support.
- Library API: `fetchRepoStats`, `renderPng`, `renderSvg`.
- Bundled Bangers and Comic Neue fonts (SIL OFL 1.1).

[Unreleased]: https://github.com/DiegoTepichin/repocomic/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/DiegoTepichin/repocomic/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/DiegoTepichin/repocomic/releases/tag/v1.0.0
