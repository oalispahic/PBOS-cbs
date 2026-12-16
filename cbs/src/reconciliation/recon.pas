unit Recon;

{ Reconciliation: prove the books are consistent.

    1. every account's cached balance = SUM of its ledger entries
    2. SUM of ALL ledger entries in the bank = 0 (double entry holds)

  A mismatch is a "break". Breaks are reported, never auto-corrected: a
  human must find out why, because the cause may be a bug or fraud. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn;

type
  TReconResult = record
    Accounts: Int64;
    Breaks: Int64;
    LedgerTotal: Int64;
    Entries: Int64;
  end;

function RunReconciliation(Db: TDb; Trace: TStrings): TReconResult;

implementation

uses sqldb, Posting;

function RunReconciliation(Db: TDb; Trace: TStrings): TReconResult;
var
  Q: TSQLQuery;
begin
  Result.Accounts := Db.ScalarInt('SELECT count(*) FROM v_reconciliation', [], 0);
  Result.LedgerTotal := Db.ScalarInt('SELECT COALESCE(SUM(amount), 0) FROM ledger_entries', [], 0);
  Result.Entries := Db.ScalarInt('SELECT count(*) FROM ledger_entries', [], 0);
  Result.Breaks := 0;
  Q := Db.Open('SELECT account_number, cached_balance, ledger_balance FROM v_reconciliation ' +
               ' WHERE difference <> 0 ORDER BY account_id', []);
  try
    while not Q.EOF do
    begin
      Inc(Result.Breaks);
      Trace.Add(Format('BREAK %s cached=%s ledger=%s', [Q.Fields[0].AsString,
        FormatMoney(Q.Fields[1].AsLargeInt), FormatMoney(Q.Fields[2].AsLargeInt)]));
      Q.Next;
    end;
  finally
    Q.Free;
  end;
  Trace.Add(Format('RECON accounts=%d entries=%d breaks=%d ledger_total=%s',
    [Result.Accounts, Result.Entries, Result.Breaks, FormatMoney(Result.LedgerTotal)]));
end;

end.
