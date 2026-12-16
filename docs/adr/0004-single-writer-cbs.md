# 0004: The CBS is the only writer

**Status:** accepted, 2026-12

## Context
The back-office needs to create customers, issue cards, reverse transactions.
Writing those rows directly from Node would be easier.

## Decision
Only the `pbos_cbs` role may write financial or static data, and it has no
DELETE. The back-office role is SELECT-only; every change it makes is an ISO
8583 message to the CBS.

## Consequences
- Every change passes the same validation and authorization rules, whoever
  asks.
- Every change is in the message log and the journal: a complete audit trail.
- Adding a back-office feature means adding a CBS message (more work, on purpose).
