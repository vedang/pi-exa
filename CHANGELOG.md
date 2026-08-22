# Changelog

All notable changes to `pi-exa` are documented here.

## Unreleased

### Added

- Deterministic isolated-Pi smoke coverage proving the package registers exactly one package-owned `exa_search` tool without credentials or network access.
- Explicitly opt-in `make test-live` acceptance harness, guarded by `PI_EXA_LIVE=1` and an inherited nonblank `EXA_API_KEY`, while default tests remain offline.

### Changed

- Aligned development compatibility with Pi SDK `0.84.2` and wildcard Pi host peer dependencies.
- Enforced current Exa request limits for cache age, additional deep-search queries, publication dates, and structured-output schemas.
- Added per-search-type end-to-end deadlines, caller cancellation, one-attempt/no-retry behavior, and bounded success and error response reads.
- Preserved current and deprecated search-type aliases plus bounded nested cost metadata while defensively formatting malformed results.
- Made truncated full-output files session-scoped, private, cleaned on shutdown, and safely degradable through `fullOutputUnavailable` when filesystem operations fail.

### Security

- Added bounded iterative response inspection and API-key redaction, structured-output traversal budgets, sanitized error excerpts, and explicit treatment of retrieved content as untrusted evidence.

## [0.1.0] — Initial release

### Added

- `exa_search` Pi tool for Exa `/search` web retrieval.
- Highlights-first defaults: `type: "auto"`, `numResults: 10`, and `contents.highlights: true`.
- Search modes, domain/date/category filters, location, moderation, cache-age, and deep-search structured-synthesis options with local validation.
- Runtime `EXA_API_KEY` authentication using canonical `Authorization: Bearer` requests, without logging or returning secrets.
- Bounded model-visible results, truncation metadata, and private `0600` temporary full-output files for truncated responses.
- Deterministic automated coverage using mocked `fetch`; no live or billable Exa API calls in test suite.
