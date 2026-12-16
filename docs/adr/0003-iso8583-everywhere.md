# 0003: ISO 8583 for terminals and internal channels

**Status:** accepted, 2026-12

## Context
The original design had the POS speak SOAP to the integration layer, which
translated to ISO 8583 for the core, and separately proposed a custom binary
protocol for Express → CBS.

## Decision
- Terminals speak ISO 8583 over TCP (TLS when configured), 2-byte length
  framing, directly to the gateway's terminal channel. That is what real card
  terminals do, and it is light enough for any device.
- The CBS speaks the same ISO 8583 dialect; no second binary protocol.
- Back-office operations are ISO 8583 too (0600 administrative messages).
- SOAP is reserved for the service channel to the friends-facing web app
  (planned), where real banks use it.

## Consequences
- One codec per language, one spec, one set of tests.
- Every message from every channel shows up in the same message log and
  journal, in the same format.
