unit Authorize;

{ Authorization: "is this request allowed?", checked before any money moves.

  Three kinds of check, each mapped to an ISO 8583 response code:
    terminal  - does this terminal exist, is it active, may its class do
                this processing code?                         -> 58
    card      - exists, not blocked / lost / stolen / expired -> 14 62 41 43 54
    account   - exists, active, right kind of account         -> 52 78 57

  The funds check lives in the posting engine, because it must happen while
  the balance row is locked. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, CbsErrors;

type
  TTerminalInfo = record
    Found: Boolean;
    TerminalId: string;
    TerminalClass: string;
    Status: string;
    MerchantId: string;
    MerchantName: string;
    SettlementAccountId: Int64;
    OfflineLimit: Int64;
  end;

  TCardInfo = record
    Found: Boolean;
    CardId: Int64;
    Pan: string;
    Status: string;
    Expiry: string;
    AccountId: Int64;
  end;

  TAccountInfo = record
    Found: Boolean;
    AccountId: Int64;
    AccountNumber: string;
    AccountClass: string;
    Status: string;
    Title: string;
    AllowNegative: Boolean;
  end;

function LoadTerminal(Db: TDb; const TerminalId: string): TTerminalInfo;
function LoadCardByPan(Db: TDb; const Pan: string): TCardInfo;
function LoadCardByUid(Db: TDb; const Uid: string): TCardInfo;
function LoadAccountByNumber(Db: TDb; const AccountNumber: string): TAccountInfo;
function LoadAccountById(Db: TDb; AccountId: Int64): TAccountInfo;
function LoadGlAccount(Db: TDb; const GlCode, BranchCode: string): TAccountInfo;

procedure RequireTerminalAllowed(const T: TTerminalInfo; const ProcessingCode: string);
procedure RequireCardUsable(const C: TCardInfo);
procedure RequireAccountUsable(const A: TAccountInfo; const Role: string);
procedure RequireCustomerAccountOrPrivileged(const A: TAccountInfo; const T: TTerminalInfo; const Role: string);

implementation

uses sqldb;

function LoadTerminal(Db: TDb; const TerminalId: string): TTerminalInfo;
var
  Q: TSQLQuery;
begin
  Result.Found := False;
  Result.TerminalId := TerminalId;
  Q := Db.Open(
    'SELECT t.terminal_class, t.status, COALESCE(t.merchant_id, ''''), COALESCE(m.name, ''''), ' +
    '       COALESCE(m.settlement_account_id, 0), t.offline_limit ' +
    '  FROM terminals t LEFT JOIN merchants m ON m.merchant_id = t.merchant_id ' +
    ' WHERE t.terminal_id = :p1', [TerminalId]);
  try
    if not Q.EOF then
    begin
      Result.Found := True;
      Result.TerminalClass := Q.Fields[0].AsString;
      Result.Status := Q.Fields[1].AsString;
      Result.MerchantId := Q.Fields[2].AsString;
      Result.MerchantName := Q.Fields[3].AsString;
      Result.SettlementAccountId := Q.Fields[4].AsLargeInt;
      Result.OfflineLimit := Q.Fields[5].AsLargeInt;
    end;
  finally
    Q.Free;
  end;
end;

function LoadCard(Db: TDb; const Column, Value: string): TCardInfo;
var
  Q: TSQLQuery;
begin
  Result.Found := False;
  Q := Db.Open('SELECT card_id, pan, status, expiry, account_id FROM cards WHERE ' + Column + ' = :p1',
    [Value]);
  try
    if not Q.EOF then
    begin
      Result.Found := True;
      Result.CardId := Q.Fields[0].AsLargeInt;
      Result.Pan := Q.Fields[1].AsString;
      Result.Status := Q.Fields[2].AsString;
      Result.Expiry := Q.Fields[3].AsString;
      Result.AccountId := Q.Fields[4].AsLargeInt;
    end;
  finally
    Q.Free;
  end;
end;

function LoadCardByPan(Db: TDb; const Pan: string): TCardInfo;
begin
  Result := LoadCard(Db, 'pan', Pan);
end;

function LoadCardByUid(Db: TDb; const Uid: string): TCardInfo;
begin
  Result := LoadCard(Db, 'uid', UpperCase(Uid));
end;

function LoadAccount(Db: TDb; const Where: string; const Params: array of const): TAccountInfo;
var
  Q: TSQLQuery;
begin
  Result.Found := False;
  Q := Db.Open('SELECT account_id, account_number, account_class, status, title, allow_negative ' +
               '  FROM accounts WHERE ' + Where, Params);
  try
    if not Q.EOF then
    begin
      Result.Found := True;
      Result.AccountId := Q.Fields[0].AsLargeInt;
      Result.AccountNumber := Q.Fields[1].AsString;
      Result.AccountClass := Q.Fields[2].AsString;
      Result.Status := Q.Fields[3].AsString;
      Result.Title := Q.Fields[4].AsString;
      Result.AllowNegative := Q.Fields[5].AsBoolean;
    end;
  finally
    Q.Free;
  end;
end;

function LoadAccountByNumber(Db: TDb; const AccountNumber: string): TAccountInfo;
begin
  Result := LoadAccount(Db, 'account_number = :p1', [AccountNumber]);
end;

function LoadAccountById(Db: TDb; AccountId: Int64): TAccountInfo;
begin
  Result := LoadAccount(Db, 'account_id = :p1', [AccountId]);
end;

function LoadGlAccount(Db: TDb; const GlCode, BranchCode: string): TAccountInfo;
begin
  Result := LoadAccount(Db, 'account_class = ''GL'' AND gl_code = :p1 AND branch_code = :p2',
    [GlCode, BranchCode]);
end;

{ Which terminal classes may send which processing codes. }
function ClassAllowed(const TerminalClass, ProcessingCode: string): Boolean;
var
  Family: string;
begin
  Family := Copy(ProcessingCode, 1, 2);
  if Family = '00' then
    Result := TerminalClass = 'POS'
  else if (Family = '01') or (Family = '21') then
    Result := (TerminalClass = 'TELLER') or (TerminalClass = 'CONSOLE')
  else if Family = '31' then
    Result := True
  else if Family = '40' then
    Result := (TerminalClass = 'ONLINE') or (TerminalClass = 'TELLER') or (TerminalClass = 'BACKOFFICE') or
              (TerminalClass = 'CONSOLE') or (TerminalClass = 'CUSTOMER')
  else if Family[1] = '9' then
    { the customer app may change the status of its own cards (freeze,
      unfreeze, cancel) and its own payment tag, nothing else administrative }
    Result := (TerminalClass = 'BACKOFFICE') or (TerminalClass = 'CONSOLE') or
              ((TerminalClass = 'CUSTOMER') and ((ProcessingCode = '940000') or (ProcessingCode = '970000')))
  else
    Result := False;
end;

procedure RequireTerminalAllowed(const T: TTerminalInfo; const ProcessingCode: string);
begin
  if not T.Found then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_TRM, 'unknown terminal ' + T.TerminalId);
  if T.Status <> 'ACTIVE' then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_TRM, 'terminal ' + T.TerminalId + ' is ' + T.Status);
  if not ClassAllowed(T.TerminalClass, ProcessingCode) then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_TRM,
      Format('%s terminals may not send processing code %s', [T.TerminalClass, ProcessingCode]));
end;

procedure RequireCardUsable(const C: TCardInfo);
var
  CurrentYYMM: string;
begin
  if not C.Found then
    raise EDecline.CreateCode(RC_NO_SUCH_CARD, 'no such card');
  if C.Status = 'BLOCKED' then
    raise EDecline.CreateCode(RC_RESTRICTED_CARD, 'card is blocked');
  if C.Status = 'LOST' then
    raise EDecline.CreateCode(RC_LOST_CARD, 'card reported lost');
  if C.Status = 'STOLEN' then
    raise EDecline.CreateCode(RC_STOLEN_CARD, 'card reported stolen');
  if C.Status = 'EXPIRED' then
    raise EDecline.CreateCode(RC_EXPIRED_CARD, 'card expired');
  if C.Status <> 'ACTIVE' then
    raise EDecline.CreateCode(RC_NO_SUCH_CARD, 'card is ' + C.Status);
  CurrentYYMM := FormatDateTime('yymm', Now);
  if C.Expiry < CurrentYYMM then
    raise EDecline.CreateCode(RC_EXPIRED_CARD, 'card expired ' + C.Expiry);
end;

procedure RequireAccountUsable(const A: TAccountInfo; const Role: string);
begin
  if not A.Found then
    raise EDecline.CreateCode(RC_NO_SUCH_ACCOUNT, Role + ' account not found');
  if A.Status <> 'ACTIVE' then
    raise EDecline.CreateCode(RC_ACCOUNT_INACTIVE, Role + ' account ' + A.AccountNumber + ' is ' + A.Status);
end;

{ Only the bank's own staff channels may move money in or out of GL
  (internal) accounts directly. A customer channel naming a GL account
  in field 102/103 is refused. }
procedure RequireCustomerAccountOrPrivileged(const A: TAccountInfo; const T: TTerminalInfo; const Role: string);
begin
  RequireAccountUsable(A, Role);
  if (A.AccountClass = 'GL') and (T.TerminalClass <> 'TELLER') and (T.TerminalClass <> 'BACKOFFICE') and
     (T.TerminalClass <> 'CONSOLE') then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, Role + ' is an internal GL account');
end;

end.
