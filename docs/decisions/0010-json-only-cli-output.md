# D10 — JSON-Only CLI Output

Date: 2026-12-13 (Asia/Seoul)

Status: accepted; supersedes the TOON encoding and format selection in
[D9](0009-consumer-authoring-contracts.md)

## Context

The CLI wrote TOON by default, and D9 added `--format json` beside it. TOON
made every consumer take a decoder dependency, and the wire format changed with
the encoder: TOON v4 writes nested arrays in a form that v2 decoders cannot
read, so a routine dependency upgrade altered a public contract.

## Decision

- Write every CLI result as one compact JSON document followed by one newline.
- Remove `--format`. One encoding needs no selector, and no release shipped the
  flag.
- Remove `@toon-format/toon` from the package.

The result envelope, exit codes, and default-empty stderr are unchanged from D9.

## Consequences

Consumers parse stdout with any JSON parser. Anything that decodes TOON from
0.1.2 or earlier must switch, which together with D9's envelope makes the next
release a pre-1.0 minor version with a migration note. People reading raw output
in a terminal see one line and can pipe it through a JSON formatter.
