# 0006: COBOL batch talks to the bank through files

**Status:** proposed, 2026-12

## Context
Real banks split work into online processing and overnight batch, often in
different languages. A COBOL batch adds realism, but connecting GnuCOBOL to
PostgreSQL needs a precompiler, and COBOL is new to the author.

## Decision
At end of day the CBS writes fixed-width extract files. COBOL programs read
those files and write report files. COBOL never touches the database.

## Consequences
- Exactly how mainframe batch works: unload, process sequentially, produce
  output.
- COBOL programs stay small, testable with sample files, and easy to learn
  from.
- Reports are as fresh as the last extract (end of day), which is how bank
  statements work anyway.

The detailed plan, with record layouts, programs and phases, is
[cobol-batch-plan.md](../cobol-batch-plan.md).
