unit Posting;

{ The posting engine: the only code in the bank that writes ledger entries.

  A posting is a set of "legs" that must sum to zero (double entry):

      account 1001  -1250   (debit  Omar)
      account 1002  +1250   (credit Adnan)

  Steps, all inside the caller's database transaction:
    1. check the legs balance (the DB re-checks at COMMIT: defense in depth)
    2. lock every touched balance row (SELECT ... FOR UPDATE), in account-id
       order so two postings can never deadlock each other
    3. check funds: no customer account may go below zero
    4. append ledger entries (with running balance) and update cached balances

  If anything fails the caller rolls back and nothing was posted. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, CbsErrors;

type
  TLeg = record
    AccountId: Int64;
    Amount: Int64;        { + credit, - debit, minor units }
  end;
  TLegs = array of TLeg;

  TPostingEngine = class
  private
    FDb: TDb;
  public
    constructor Create(ADb: TDb);
    { EnforceFunds = False is a "forced post": reversals and offline advices,
      where the money already moved in the real world and must be booked. }
    procedure Post(TransactionId: Int64; const Legs: TLegs; const BusinessDate: string;
      EnforceFunds: Boolean; Trace: TStrings);
    function BalanceOf(AccountId: Int64): Int64;
  end;

function Leg(AccountId, Amount: Int64): TLeg;
function FormatMoney(Minor: Int64): string;

implementation

uses sqldb;

function Leg(AccountId, Amount: Int64): TLeg;
begin
  Result.AccountId := AccountId;
  Result.Amount := Amount;
end;

function FormatMoney(Minor: Int64): string;
var
  Sign: string;
  Abs64: Int64;
begin
  if Minor < 0 then Sign := '-' else Sign := '';
  Abs64 := Abs(Minor);
  Result := Sign + IntToStr(Abs64 div 100) + '.' + Format('%.2d', [Abs64 mod 100]);
end;

constructor TPostingEngine.Create(ADb: TDb);
begin
  inherited Create;
  FDb := ADb;
end;

function TPostingEngine.BalanceOf(AccountId: Int64): Int64;
begin
  Result := FDb.ScalarInt('SELECT posted_balance FROM account_balances WHERE account_id = :p1',
    [AccountId], 0);
end;

procedure TPostingEngine.Post(TransactionId: Int64; const Legs: TLegs; const BusinessDate: string;
  EnforceFunds: Boolean; Trace: TStrings);
var
  Sorted: TLegs;
  NewBalance: array of Int64;
  Numbers: array of string;
  i, j: Integer;
  Total, Current, EntryId: Int64;
  Tmp: TLeg;
  AllowNegative: Boolean;
  AccountNumber: string;
  Q: TSQLQuery;
begin
  { 1. balanced? }
  Total := 0;
  for i := 0 to High(Legs) do
    Total := Total + Legs[i].Amount;
  if Total <> 0 then
    raise Exception.CreateFmt('internal error: legs of transaction %d sum to %d', [TransactionId, Total]);

  { sort by account id (deadlock-free lock order) }
  Sorted := Copy(Legs);
  for i := 1 to High(Sorted) do
  begin
    Tmp := Sorted[i];
    j := i - 1;
    while (j >= 0) and (Sorted[j].AccountId > Tmp.AccountId) do
    begin
      Sorted[j + 1] := Sorted[j];
      Dec(j);
    end;
    Sorted[j + 1] := Tmp;
  end;

  { 2 + 3. lock and check funds before writing anything }
  SetLength(NewBalance, Length(Sorted));
  SetLength(Numbers, Length(Sorted));
  for i := 0 to High(Sorted) do
  begin
    Q := FDb.Open(
      'SELECT b.posted_balance, a.allow_negative, a.account_number ' +
      '  FROM account_balances b JOIN accounts a ON a.account_id = b.account_id ' +
      ' WHERE b.account_id = :p1 FOR UPDATE OF b', [Sorted[i].AccountId]);
    try
      if Q.EOF then
        raise Exception.CreateFmt('internal error: no balance row for account %d', [Sorted[i].AccountId]);
      Current := Q.Fields[0].AsLargeInt;
      AllowNegative := Q.Fields[1].AsBoolean;
      AccountNumber := Q.Fields[2].AsString;
      Numbers[i] := AccountNumber;
    finally
      Q.Free;
    end;
    NewBalance[i] := Current + Sorted[i].Amount;
    Trace.Add(Format('LOCK %s balance=%s', [AccountNumber, FormatMoney(Current)]));
    if EnforceFunds and (Sorted[i].Amount < 0) and (NewBalance[i] < 0) and not AllowNegative then
      raise EDecline.CreateCode(RC_INSUFFICIENT,
        Format('insufficient funds on %s: balance %s, needs %s',
          [AccountNumber, FormatMoney(Current), FormatMoney(-Sorted[i].Amount)]));
    if (NewBalance[i] < 0) and not AllowNegative then
      Trace.Add(Format('FORCED %s goes negative (%s): posted anyway', [AccountNumber, FormatMoney(NewBalance[i])]));
  end;

  { 4. append entries and move cached balances }
  for i := 0 to High(Sorted) do
  begin
    EntryId := FDb.ScalarInt(
      'INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after, business_date) ' +
      'VALUES (:p1, :p2, :p3, :p4, CAST(:p5 AS date)) RETURNING entry_id',
      [TransactionId, Sorted[i].AccountId, Sorted[i].Amount, NewBalance[i], BusinessDate], 0);
    FDb.Exec(
      'UPDATE account_balances SET posted_balance = :p1, last_entry_id = :p2, updated_at = now() ' +
      ' WHERE account_id = :p3', [NewBalance[i], EntryId, Sorted[i].AccountId]);
    if Sorted[i].Amount < 0 then
      Trace.Add(Format('DEBIT  %s %s -> %s (entry %d)',
        [Numbers[i], FormatMoney(Sorted[i].Amount), FormatMoney(NewBalance[i]), EntryId]))
    else
      Trace.Add(Format('CREDIT %s +%s -> %s (entry %d)',
        [Numbers[i], FormatMoney(Sorted[i].Amount), FormatMoney(NewBalance[i]), EntryId]));
  end;
end;

end.
