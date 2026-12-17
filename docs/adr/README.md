# Architecture decision records

Short notes on decisions that shaped the system, so that "why is it like
this?" has an answer. New decisions get the next number; old ones are never
rewritten, only superseded.

| # | Decision |
|---|---|
| [0001](0001-monorepo.md) | One repository, separate services |
| [0002](0002-postgresql.md) | PostgreSQL instead of MariaDB or Oracle |
| [0003](0003-iso8583-everywhere.md) | ISO 8583 for terminals and internal channels; SOAP only for the service channel |
| [0004](0004-single-writer-cbs.md) | The CBS is the only writer |
| [0005](0005-serial-processing.md) | The CBS processes one message at a time |
| [0006](0006-cobol-batch-via-files.md) | COBOL batch talks to the bank through files |
| [0007](0007-customer-channel.md) | A separate customer channel, as an installable web app |
