# Changelog

All notable changes to `pi-exa` are documented here.

## Unreleased

## [0.1.0] — Initial release

### Added

- `exa_search` Pi tool for Exa `/search` web retrieval.
- Highlights-first defaults: `type: "auto"`, `numResults: 10`, and `contents.highlights: true`.
- Search modes, domain/date/category filters, location, moderation, cache-age, and deep-search structured-synthesis options with local validation.
- Runtime `EXA_API_KEY` authentication using canonical `Authorization: Bearer` requests, without logging or returning secrets.
- Bounded model-visible results, truncation metadata, and private `0600` temporary full-output files for truncated responses.
- Deterministic automated coverage using mocked `fetch`; no live or billable Exa API calls in test suite.
