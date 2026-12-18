unit SysState;

{ Process-wide state the operator console can see and change:

    - the bank's parameters, read fresh at the start of every request
      (bank_parameters is the single place they live; no restart needed)
    - who is asking: the operator behind the current request, if any
    - run-time facts: start time, request counter, open connections

  Requests are processed one at a time (network/server.pas), so Ctx is only
  ever touched by the request in flight. The connection list is changed by
  connection threads outside that lock and has its own. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn;

const
  CBS_VERSION = '0.2.0';

type
  TBankParams = record
    BankStatus: string;          { NEW until installed, then OPEN }
    BankCode: string;
    BankName: string;
    BranchCode: string;
    BusinessDate: string;
    CardBin: string;
    CardValidityMonths: Integer;
    CardTxnLimit: Int64;         { 0 = no limit }
    DefaultOfflineLimit: Int64;
    P2PTxnLimit: Int64;          { customer app payments: per payment, 0 = no limit }
    P2PDailyLimit: Int64;        { ... and per customer per business day }
    Authorization: string;       { OPEN or STOPPED }
    AuthorizationReason: string;
  end;

  TRequestCtx = record
    Params: TBankParams;
    OperatorId: string;          { '' when no operator session }
    OperatorRole: string;
    SessionToken: string;
    { the customer on whose behalf the customer channel (class CUSTOMER)
      sends this request: field 48 CIF=, '' for every other channel }
    CustomerCif: string;
  end;

var
  Ctx: TRequestCtx;
  StartedAt: TDateTime;
  DangerZoneEnabled: Boolean = False;

{ Reads bank_parameters; the caller must have a transaction open. }
function LoadParams(Db: TDb): TBankParams;

procedure CountRequest;
function RequestCount: Int64;
procedure ConnectionOpened(const Peer: string);
procedure ConnectionClosed(const Peer: string);
function ConnectionCount: Integer;
function ConnectionPeers: string;

implementation

uses sqldb, SyncObjs;

var
  ConnLock: TCriticalSection;
  Peers: TStringList;
  Requests: Int64 = 0;

function LoadParams(Db: TDb): TBankParams;
var
  Q: TSQLQuery;
  N, V: string;
begin
  Result.BankStatus := 'NEW';
  Result.BankCode := '777';
  Result.BranchCode := '001';
  Result.BusinessDate := '';
  Result.CardBin := '777001';
  Result.CardValidityMonths := 48;
  Result.CardTxnLimit := 0;
  Result.DefaultOfflineLimit := 2000;
  Result.P2PTxnLimit := 0;
  Result.P2PDailyLimit := 0;
  Result.Authorization := 'OPEN';
  Result.AuthorizationReason := '';
  Q := Db.Open('SELECT name, value FROM bank_parameters', []);
  try
    while not Q.EOF do
    begin
      N := Q.Fields[0].AsString;
      V := Q.Fields[1].AsString;
      case N of
        'BANK_STATUS':           Result.BankStatus := V;
        'BANK_CODE':             Result.BankCode := V;
        'BRANCH_CODE':           Result.BranchCode := V;
        'BUSINESS_DATE':         Result.BusinessDate := V;
        'CARD_BIN':              Result.CardBin := V;
        'CARD_VALIDITY_MONTHS':  Result.CardValidityMonths := StrToIntDef(V, 48);
        'CARD_TXN_LIMIT':        Result.CardTxnLimit := StrToInt64Def(V, 0);
        'DEFAULT_OFFLINE_LIMIT': Result.DefaultOfflineLimit := StrToInt64Def(V, 2000);
        'P2P_TXN_LIMIT':         Result.P2PTxnLimit := StrToInt64Def(V, 0);
        'P2P_DAILY_LIMIT':       Result.P2PDailyLimit := StrToInt64Def(V, 0);
        'AUTHORIZATION':         Result.Authorization := V;
        'AUTHORIZATION_REASON':  Result.AuthorizationReason := V;
      end;
      Q.Next;
    end;
  finally
    Q.Free;
  end;
  Result.BankName := Db.ScalarStr('SELECT name FROM bank LIMIT 1', [], '');
end;

procedure CountRequest;
begin
  InterlockedIncrement64(Requests);
end;

function RequestCount: Int64;
begin
  Result := Requests;
end;

procedure ConnectionOpened(const Peer: string);
begin
  ConnLock.Acquire;
  try
    Peers.Add(Peer);
  finally
    ConnLock.Release;
  end;
end;

procedure ConnectionClosed(const Peer: string);
var
  i: Integer;
begin
  ConnLock.Acquire;
  try
    i := Peers.IndexOf(Peer);
    if i >= 0 then
      Peers.Delete(i);
  finally
    ConnLock.Release;
  end;
end;

function ConnectionCount: Integer;
begin
  ConnLock.Acquire;
  try
    Result := Peers.Count;
  finally
    ConnLock.Release;
  end;
end;

function ConnectionPeers: string;
begin
  ConnLock.Acquire;
  try
    Peers.Delimiter := ',';
    Peers.StrictDelimiter := True;
    Result := Peers.DelimitedText;
  finally
    ConnLock.Release;
  end;
end;

initialization
  ConnLock := TCriticalSection.Create;
  Peers := TStringList.Create;
  StartedAt := Now;

finalization
  Peers.Free;
  ConnLock.Free;

end.
