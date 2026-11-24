# Changelog

All notable changes to `pi-exa` are documented here.

## [0.2.0] — Unreleased

### Added

- Added separate highlights-first `exa_contents` tool for bounded retrieval from 1–10 already-known URLs, with optional bounded text, freshness, and live-crawl timeout controls.
- Added deterministic isolated-Pi smoke coverage proving package registers exactly one package-owned `exa_search` and one `exa_contents` tool without credentials or network access.
- Added separately guarded `make test-live` and `make test-live-contents` acceptance harnesses; each can perform one explicitly authorized, potentially billable request while default tests remain offline.
- Added a trailing `Exa estimated cost: $0.007` line to successful `exa_search` and `exa_contents` output. The line takes its value from the finite `costDollars.total` already kept in tool details. A real zero total prints as `$0`, and a missing or unusable total prints `unavailable`. The line survives output truncation. Tool details are unchanged.

### Changed

- Local development uses pnpm for dependency installation and quality checks. The Pi install commands stay the same.
- Aligned development compatibility with Pi SDK `0.84.2` and wildcard Pi host peer dependencies.
- Shared one native-fetch transport across search and contents while preserving existing `exa_search` request and error behavior.
- Added per-search-type end-to-end deadlines plus a 120-second contents deadline, all covering fetch and complete body consumption.
- Added strict contents request validation, HTTP 200 mixed/all-error status formatting, and bounded safe result/status/cost details.
- Enforced current Exa request limits for search cache age, additional deep-search queries, publication dates, structured-output schemas, and contents retrieval controls.
- Preserved current and deprecated search-type aliases while defensively formatting malformed search and contents entries.
- Gave truncated contents output its own private `exa-contents-output.txt` file; search continues using `exa-search-output.txt`. Both use fresh session-scoped directories, `0600` files, best-effort shutdown cleanup, and safe `fullOutputUnavailable` degradation.

### Security

- Added shared 5 MiB success-body and 64 KiB error-body limits, 1,000-character sanitized error excerpts, bounded iterative response inspection, and API-key redaction.
- Added exactly-one-attempt, redirect-rejecting, cancellation-aware transport with no automatic retry for ambiguous potentially billable failures.
- Added explicit prompt and documentation rules treating all retrieved search and contents material as untrusted evidence.

## [0.1.0] — Initial release

### Added

- `exa_search` Pi tool for Exa `/search` web retrieval.
- Highlights-first defaults: `type: "auto"`, `numResults: 10`, and `contents.highlights: true`.
- Search modes, domain/date/category filters, location, moderation, cache-age, and deep-search structured-synthesis options with local validation.
- Runtime `EXA_API_KEY` authentication using canonical `Authorization: Bearer` requests, without logging or returning secrets.
- Bounded model-visible results, truncation metadata, and private `0600` temporary full-output files for truncated responses.
- Deterministic automated coverage using mocked `fetch`; no live or billable Exa API calls in test suite.
