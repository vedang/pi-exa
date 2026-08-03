# pi-exa

`pi-exa` is Bun-only Pi package scaffold for future Exa web-search integration.

> **Status:** `exa_search` is not implemented yet. This revision registers no tools, sends no Exa requests, and reads no API key.

## Requirements

- Bun `1.3.14`
- Node.js `>=22.19.0`
- Pi compatible with SDK `0.80.10`

## Load locally

Install from local checkout:

```bash
pi install /absolute/path/to/pi-exa
```

Use `-l` for project-local installation:

```bash
pi install /absolute/path/to/pi-exa -l
```

Try checkout for one run without installing:

```bash
pi -e /absolute/path/to/pi-exa
```

Pi packages execute extension code with host-process access. Review package source before installation.

## Development

```bash
bun install
make format
make check
make test
```

`bun.lock` is authoritative. Do not create or commit `package-lock.json`.

## Planned scope

Future iterations will add `exa_search`. Until then, no Exa API behavior, authentication handling, request defaults, or search results exist in this package.
