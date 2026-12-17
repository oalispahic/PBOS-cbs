unit ConLink;

{ The console's two connections:

    - an ISO 8583 link to the CBS, exactly like a terminal's: every change
      the console makes is a message the core validates, posts and logs
    - a read-only PostgreSQL connection (role pbos_backoffice) for
      inquiries, so a long statement does not have to fit in field 48

  Plus the request plumbing: STAN counter, RRN, the operator session token
  added to field 48 of every request, and fetching the core's processing
  trace for a request from message_log. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, ssockets, Iso8583, DbConn;

type
  EConsole = class(Exception);

  TSession = record
    Token: string;
    OperatorId: string;
    Name: string;
    Role: string;
  end;

  TCoreTrace = record
    Found: Boolean;
    Lines: string;
    ElapsedUs: Int64;
    TransactionId: Int64;
  end;

var
  Session: TSession;
  TerminalId: string = 'CONSOLE1';
  AcquirerId: string = '2';
  ConsoleDb: TDb = nil;

procedure InitConsoleLink;
procedure CloseConsoleLink;

{ A request with the header fields every sender includes: 7 11 12 13 32 37 41. }
function NewRequest(const MTI, ProcCode: string): TIsoMessage;
{ KEY=VALUE pairs for field 48; empty values are left out. }
function Kv(const Pairs: array of string): string;
{ Sends Req (adding SES= to field 48 when signed on) and returns the
  response. Raises EConsole when the CBS cannot be reached. }
function CoreRequest(Req: TIsoMessage): TIsoMessage;
function CoreTraceFor(const Tid, Stan: string): TCoreTrace;
function DbAvailable: Boolean;
function ResponseText(const Rc: string): string;

implementation

uses DateUtils, Wire, fpjson, jsonparser, sqldb;

var
  Sock: TInetSocket = nil;
  Stan: Integer;
  CbsHost: string;
  CbsPort: Integer;
  Codes: TJSONObject = nil;

function Env(const Name, Default: string): string;
begin
  Result := GetEnvironmentVariable(Name);
  if Result = '' then
    Result := Default;
end;

procedure LoadCodes(const SpecPath: string);
var
  FileName: string;
  S: TStringList;
begin
  FileName := ExtractFilePath(SpecPath) + 'codes.json';
  if not FileExists(FileName) then
    Exit;
  S := TStringList.Create;
  try
    S.LoadFromFile(FileName);
    Codes := GetJSON(S.Text) as TJSONObject;
  except
    Codes := nil;
  end;
  S.Free;
end;

function ResponseText(const Rc: string): string;
var
  RcObj: TJSONData;
begin
  Result := '';
  if Codes = nil then
    Exit;
  RcObj := Codes.FindPath('responseCodes.' + Rc + '.text');
  if RcObj <> nil then
    Result := UpperCase(RcObj.AsString);
end;

procedure InitConsoleLink;
begin
  CbsHost := Env('MAREX_CBS_HOST', Env('CBS_HOST', '127.0.0.1'));
  CbsPort := StrToIntDef(Env('MAREX_CBS_PORT', Env('CBS_PORT', '7000')), 7000);
  TerminalId := UpperCase(Env('MAREX_TERMINAL', 'CONSOLE1'));
  { random start: two consoles (or two cron runs) started in the same second
    must not reuse each other's STANs, which would make their RRNs collide }
  Randomize;
  Stan := Random(999999);
  LoadCodes(Env('CBS_SPEC_PATH', '../spec/iso8583/fields.json'));
  ConsoleDb := TDb.Create(
    Env('MAREX_DB_HOST', Env('CBS_DB_HOST', '127.0.0.1')),
    StrToIntDef(Env('MAREX_DB_PORT', Env('CBS_DB_PORT', '5432')), 5432),
    Env('MAREX_DB_NAME', Env('CBS_DB_NAME', 'pbos')),
    Env('MAREX_DB_USER', 'pbos_backoffice'),
    Env('MAREX_DB_PASSWORD', ''),
    'marex-console');
end;

procedure CloseConsoleLink;
begin
  FreeAndNil(Sock);
  FreeAndNil(ConsoleDb);
end;

function DbAvailable: Boolean;
begin
  try
    ConsoleDb.EnsureConnected;
    Result := True;
  except
    Result := False;
  end;
end;

procedure Connect;
begin
  if Sock <> nil then
    Exit;
  try
    Sock := TInetSocket.Create(CbsHost, CbsPort);
    Sock.IOTimeout := 20000;
  except
    on E: Exception do
    begin
      Sock := nil;
      raise EConsole.CreateFmt('CBS NOT REACHABLE AT %s:%d (%s)', [CbsHost, CbsPort, E.Message]);
    end;
  end;
end;

function NextStan: string;
begin
  Stan := (Stan mod 999999) + 1;
  Result := Format('%.6d', [Stan]);
end;

function NewRequest(const MTI, ProcCode: string): TIsoMessage;
var
  S: string;
  T: TDateTime;
begin
  T := Now;
  S := NextStan;
  Result := TIsoMessage.Create;
  Result.MTI := MTI;
  if ProcCode <> '' then
    Result.SetField(3, ProcCode);
  Result.SetField(7, FormatDateTime('mmddhhnnss', LocalTimeToUniversal(T)));
  Result.SetField(11, S);
  Result.SetField(12, FormatDateTime('hhnnss', T));
  Result.SetField(13, FormatDateTime('mmdd', T));
  Result.SetField(32, AcquirerId);
  Result.SetField(37, FormatDateTime('yymmdd', T) + S);
  Result.SetField(41, TerminalId);
end;

function Kv(const Pairs: array of string): string;
var
  i: Integer;
  V: string;
begin
  Result := '';
  i := 0;
  while i < High(Pairs) do
  begin
    V := StringReplace(Trim(Pairs[i + 1]), ';', ',', [rfReplaceAll]);
    if V <> '' then
    begin
      if Result <> '' then
        Result := Result + ';';
      Result := Result + Pairs[i] + '=' + V;
    end;
    Inc(i, 2);
  end;
end;

function CoreRequest(Req: TIsoMessage): TIsoMessage;
var
  Raw, F48: string;
begin
  if Session.Token <> '' then
  begin
    F48 := Req.F(48);
    if F48 <> '' then
      F48 := F48 + ';';
    Req.SetField(48, F48 + 'SES=' + Session.Token);
  end;
  Connect;
  try
    WriteFrame(Sock, Req.Pack);
    if not ReadFrame(Sock, Raw) then
      raise EConsole.Create('THE CBS CLOSED THE CONNECTION');
  except
    on E: EConsole do
    begin
      FreeAndNil(Sock);
      raise;
    end;
    on E: Exception do
    begin
      FreeAndNil(Sock);
      raise EConsole.Create('NO ANSWER FROM THE CBS: ' + E.Message);
    end;
  end;
  Result := TIsoMessage.Create;
  try
    Result.Unpack(Raw);
  except
    Result.Free;
    raise;
  end;
end;

function CoreTraceFor(const Tid, Stan: string): TCoreTrace;
var
  Q: TSQLQuery;
begin
  Result.Found := False;
  Result.Lines := '';
  Result.ElapsedUs := -1;
  Result.TransactionId := 0;
  if not DbAvailable then
    Exit;
  try
    ConsoleDb.StartTx;
    try
      Q := ConsoleDb.Open(
        'SELECT COALESCE(processing_trace, ''''), COALESCE(elapsed_us, -1), COALESCE(transaction_id, 0) ' +
        '  FROM message_log WHERE direction = ''OUT'' AND terminal_id = :p1 AND stan = :p2 ' +
        ' ORDER BY message_id DESC LIMIT 1', [Tid, Stan]);
      try
        if not Q.EOF then
        begin
          Result.Found := True;
          Result.Lines := Q.Fields[0].AsString;
          Result.ElapsedUs := Q.Fields[1].AsLargeInt;
          Result.TransactionId := Q.Fields[2].AsLargeInt;
        end;
      finally
        Q.Free;
      end;
    finally
      ConsoleDb.Rollback;
    end;
  except
    ConsoleDb.Disconnect;
  end;
end;

end.
