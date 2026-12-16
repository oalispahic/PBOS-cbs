# 0005: The CBS processes one message at a time

**Status:** accepted, 2026-12

## Context
Concurrent payments against the same balance are the classic source of
double-spend bugs. Correct concurrent posting needs careful locking and
testing.

## Decision
One thread per connection reads messages; a global lock lets exactly one
message through the processor at a time. The posting engine still locks
balance rows with `SELECT ... FOR UPDATE` in account-id order.

## Consequences
- No races between payments, at a throughput (hundreds per second) far above
  what a friend group needs.
- A slow request delays the others; the gateway's timeout and reversals cover
  that case.
- Parallelising later only means removing the global lock: the row locks are
  already there.
