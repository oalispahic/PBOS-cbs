# 0002: PostgreSQL

**Status:** accepted, 2026-12. Supersedes the MariaDB schema in the first commit.

## Context
Options considered: MariaDB (original plan), Oracle Database Free (what many
commercial cores run on: Finacle, FLEXCUBE, Temenos), IBM Db2, YottaDB (MUMPS,
used by FIS Profile). The server is an x86 Ryzen with ~6 GB free; the
preference was "most compatible and light".

## Decision
PostgreSQL 18.

## Consequences
- Free Pascal's best-maintained database connector (`TPQConnection`).
- About 100-200 MB of RAM versus Oracle Free's 2 GB reservation.
- The ledger rules can live in the database: deferred constraint trigger for
  balanced transactions, triggers blocking UPDATE/DELETE, column-level grants.
- We lose the brand name of the typical commercial core; the legacy patterns
  (ISO 8583, double entry, journal, business date, batch) carry the realism.
