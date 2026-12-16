# 0001: One repository, separate services

**Status:** accepted, 2026-12

## Context
Five parts (Pascal CBS, Node gateway, back-office, C terminal, SQL schema)
written by one person, deployed to one server, and bound together by shared
contracts: the ISO 8583 dialect, the database schema, response codes.

## Decision
One repository. Each part is its own directory, its own process and its own
container. Contracts live once, in `spec/` and `db/`, and are loaded at
runtime by every component.

## Consequences
- Changing a field is one commit touching spec, both codecs and docs; tests
  run against the same spec file on both sides.
- One `docker compose up` deploys everything.
- Service boundaries are enforced at runtime (separate processes, ports and
  database roles), not by repository walls.
- The terminal firmware still lives here but is built and deployed separately
  for its own hardware.
