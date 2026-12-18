unit SysOps;

{ Operators, sessions and system control: the core side of the operator
  console (marex) and of the back-office's setup wizard and danger zone.

  Administrative (0600) codes handled here:

    900000  install bank        48: BANK_NAME;BANK_CODE;COUNTRY;BRANCH_CODE;BRANCH_NAME;
                                    BUSINESS_DATE;CARD_BIN;CARD_VALIDITY_MONTHS;CARD_TXN_LIMIT;
                                    DEFAULT_OFFLINE_LIMIT;OPR;OPR_NAME;PWD
    909000  scrap bank          48: CONFIRM=<bank name>           (needs CBS_DANGER_ZONE=1)
    990000  operator sign-on    48: OPR;PWD                       -> 48: SES;OPR;NAME;ROLE;...
    991000  operator sign-off   48: SES
    992000  system status                                         -> 48: VERSION;UPTIME;AUTH;...
    993000  terminal control    48: TID;ACTION=OPEN|CLOSE|DECOMMISSION;REASON
    994000  authorization switch 48: MODE=STOP|RESUME;REASON
    995000  log level           48: LEVEL=DEBUG|INFO|WARN|ERROR
    997000  operator maintenance 48: ACTION=ADD|ENABLE|DISABLE|ROLE|PASSWORD;OPR;NAME;ROLE;PWD
    998000  set parameter       48: PARAM;VALUE

  Who may do what is decided here too (RoleAllows), not in the console: a
  client can be modified, the core cannot. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, Iso8583;

const
  SESSION_IDLE_MINUTES = 60;
  MAX_FAILED_SIGNONS = 5;

function IsSystemCode(const ProcCode: string): Boolean;
procedure HandleSystemAdmin(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);

{ Looks up the session token in field 48 (SES=) and fills Ctx.Operator*. }
procedure ResolveSession(Db: TDb; const Token: string; Trace: TStrings);
function RoleAllows(const Role, MTI, ProcCode: string): Boolean;
function ActionName(const MTI, ProcCode: string): string;
{ One audit_log row; never raises. }
procedure WriteAudit(Db: TDb; Req, Resp: TIsoMessage; const Outcome: string);

implementation

uses sqldb, fpjson, DateUtils, CbsErrors, KvData, Logger, Journal, SysState;

function IsSystemCode(const ProcCode: string): Boolean;
begin
  case ProcCode of
    '900000', '909000', '990000', '991000', '992000', '993000', '994000', '995000', '997000', '998000':
      Result := True;
  else
    Result := False;
  end;
end;

function ActionName(const MTI, ProcCode: string): string;
begin
  if MTI = '0400' then
    Exit('REVERSAL');
  if MTI = '0800' then
    Exit('NETWORK');
  if (MTI = '0200') or (MTI = '0220') then
  begin
    case Copy(ProcCode, 1, 2) of
      '00': Result := 'PURCHASE';
      '01': Result := 'CASH WITHDRAWAL';
      '21': Result := 'CASH DEPOSIT';
      '31': Result := 'BALANCE INQUIRY';
      '40': Result := 'TRANSFER';
    else
      Result := 'FINANCIAL ' + ProcCode;
    end;
    Exit;
  end;
  case ProcCode of
    '900000': Result := 'INSTALL BANK';
    '909000': Result := 'SCRAP BANK';
    '910000': Result := 'CREATE CUSTOMER';
    '920000': Result := 'OPEN ACCOUNT';
    '930000': Result := 'ISSUE CARD';
    '940000': Result := 'CHANGE CARD STATUS';
    '950000': Result := 'REGISTER TERMINAL';
    '960000': Result := 'RECONCILIATION';
    '970000': Result := 'PAYMENT TAG';
    '990000': Result := 'SIGN-ON';
    '991000': Result := 'SIGN-OFF';
    '992000': Result := 'SYSTEM STATUS';
    '993000': Result := 'TERMINAL CONTROL';
    '994000': Result := 'AUTHORIZATION SWITCH';
    '995000': Result := 'LOG LEVEL';
    '997000': Result := 'OPERATOR MAINTENANCE';
    '998000': Result := 'SET PARAMETER';
  else
    Result := 'ADMIN ' + ProcCode;
  end;
end;

{ AUDITOR looks, OPERATOR works, ADMIN runs the bank. Messages without an
  operator (terminals, the back-office's own channel) are not checked here:
  the terminal-class rules in Authorize apply to them. }
function RoleAllows(const Role, MTI, ProcCode: string): Boolean;
begin
  if Role = 'ADMIN' then
    Exit(True);
  if MTI = '0800' then
    Exit(True);
  case ProcCode of
    '990000', '991000', '992000', '960000', '997000':  { 997000: own password only, checked below }
      if MTI = '0600' then
        Exit(True);
  end;
  if Role = 'AUDITOR' then
    Exit((MTI = '0200') and (Copy(ProcCode, 1, 2) = '31'));
  if Role = 'OPERATOR' then
  begin
    if (MTI = '0200') or (MTI = '0400') then
      Exit(True);
    if MTI = '0600' then
      Exit(((ProcCode >= '910000') and (ProcCode <= '959999')) or (ProcCode = '970000') or (ProcCode = '993000'));
  end;
  Result := False;
end;

{ "TPQConnection : Execution of query failed (PostgreSQL: ERROR:  x\n...)" -> "x" }
function CleanDbError(const Msg: string): string;
var
  P: Integer;
begin
  Result := Msg;
  P := Pos('ERROR:', Result);
  if P > 0 then
    Result := Trim(Copy(Result, P + 6, MaxInt));
  P := Pos(#10, Result);
  if P > 0 then
    Result := Copy(Result, 1, P - 1);
  P := Pos('CONTEXT:', Result);
  if P > 0 then
    Result := Copy(Result, 1, P - 1);
  Result := Trim(Result);
  while (Result <> '') and (Result[Length(Result)] in [')', '.', ' ']) do
    SetLength(Result, Length(Result) - 1);
end;

function Need(Req: TIsoMessage; const Key: string): string;
begin
  Result := KvGet(Req.F(48), Key);
  if Result = '' then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'field 48 must contain ' + Key + '=');
end;

{ ------------------------------------------------------------------------- }
{ Sessions                                                                   }
{ ------------------------------------------------------------------------- }

procedure ResolveSession(Db: TDb; const Token: string; Trace: TStrings);
var
  Q: TSQLQuery;
  Status, Hash: string;
begin
  Ctx.OperatorId := '';
  Ctx.OperatorRole := '';
  Ctx.SessionToken := '';
  Db.StartTx;
  try
    Hash := Db.ScalarStr('SELECT encode(digest(CAST(:p1 AS text), ''sha256''), ''hex'')', [Token], '');
    Q := Db.Open(
      'SELECT s.operator_id, o.role, o.status, s.ended_at IS NOT NULL, ' +
      '       s.last_used_at < now() - make_interval(mins => CAST(:p1 AS integer)) ' +
      '  FROM operator_sessions s JOIN operators o ON o.operator_id = s.operator_id ' +
      ' WHERE s.token_hash = :p2', [SESSION_IDLE_MINUTES, Hash]);
    try
      if Q.EOF then
        raise EDecline.CreateCode(RC_SECURITY, 'unknown operator session: sign on again');
      if Q.Fields[3].AsBoolean then
        raise EDecline.CreateCode(RC_SECURITY, 'operator session was signed off');
      if Q.Fields[4].AsBoolean then
        raise EDecline.CreateCode(RC_SECURITY,
          Format('operator session expired after %d idle minutes: sign on again', [SESSION_IDLE_MINUTES]));
      Status := Q.Fields[2].AsString;
      if Status <> 'ACTIVE' then
        raise EDecline.CreateCode(RC_SECURITY, 'operator ' + Q.Fields[0].AsString + ' is ' + Status);
      Ctx.OperatorId := Q.Fields[0].AsString;
      Ctx.OperatorRole := Q.Fields[1].AsString;
      Ctx.SessionToken := Token;
    finally
      Q.Free;
    end;
    Db.Exec('UPDATE operator_sessions SET last_used_at = now() WHERE token_hash = :p1', [Hash]);
    Db.Commit;
  except
    Db.Rollback;
    raise;
  end;
  Trace.Add(Format('OPERATOR %s (%s) session ok', [Ctx.OperatorId, Ctx.OperatorRole]));
end;

procedure SignOn(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Opr, Pwd, Name, Role, Status, Token: string;
  Attempts: Integer;
  Match: Boolean;
  Q: TSQLQuery;
begin
  Opr := UpperCase(Need(Req, 'OPR'));
  Pwd := Need(Req, 'PWD');
  Db.StartTx;
  Q := Db.Open('SELECT name, role, status, failed_attempts, password_hash = crypt(CAST(:p1 AS text), password_hash) ' +
               '  FROM operators WHERE operator_id = :p2', [Pwd, Opr]);
  try
    if Q.EOF then
    begin
      Trace.Add('SIGN-ON refused: no operator ' + Opr);
      raise EDecline.CreateCode(RC_SECURITY, 'invalid operator or password');
    end;
    Name := Q.Fields[0].AsString;
    Role := Q.Fields[1].AsString;
    Status := Q.Fields[2].AsString;
    Attempts := Q.Fields[3].AsInteger;
    Match := Q.Fields[4].AsBoolean;
  finally
    Q.Free;
  end;
  if Status <> 'ACTIVE' then
  begin
    Trace.Add(Format('SIGN-ON refused: operator %s is %s', [Opr, Status]));
    raise EDecline.CreateCode(RC_SECURITY, 'operator ' + Opr + ' is ' + Status);
  end;
  if not Match then
  begin
    Inc(Attempts);
    { Like RACF on a mainframe: too many wrong passwords revokes the user,
      and only another administrator can let them back in. }
    if Attempts >= MAX_FAILED_SIGNONS then
      Db.Exec('UPDATE operators SET failed_attempts = :p1, status = ''REVOKED'' WHERE operator_id = :p2',
        [Attempts, Opr])
    else
      Db.Exec('UPDATE operators SET failed_attempts = :p1 WHERE operator_id = :p2', [Attempts, Opr]);
    Db.Commit;
    Trace.Add(Format('SIGN-ON refused: wrong password for %s (attempt %d of %d)', [Opr, Attempts, MAX_FAILED_SIGNONS]));
    if Attempts >= MAX_FAILED_SIGNONS then
      raise EDecline.CreateCode(RC_SECURITY, 'too many wrong passwords: operator ' + Opr + ' is now REVOKED');
    raise EDecline.CreateCode(RC_SECURITY, 'invalid operator or password');
  end;
  Token := Db.ScalarStr('SELECT encode(gen_random_bytes(16), ''hex'')', [], '');
  Db.Exec('INSERT INTO operator_sessions (token_hash, operator_id, terminal_id) ' +
          'VALUES (encode(digest(CAST(:p1 AS text), ''sha256''), ''hex''), :p2, :p3)', [Token, Opr, Req.F(41)]);
  Db.Exec('UPDATE operators SET failed_attempts = 0, last_signon_at = now() WHERE operator_id = :p1', [Opr]);
  Db.Commit;
  Ctx.OperatorId := Opr;
  Ctx.OperatorRole := Role;
  Trace.Add(Format('SIGN-ON %s %s (%s) at %s', [Opr, Name, Role, Req.F(41)]));
  Resp.SetField(48, Format('SES=%s;OPR=%s;NAME=%s;ROLE=%s;BANK=%s;BUSINESS_DATE=%s',
    [Token, Opr, Name, Role, Ctx.Params.BankName, Ctx.Params.BusinessDate]));
end;

procedure SignOff(Db: TDb; Trace: TStrings);
begin
  if Ctx.SessionToken = '' then
    raise EDecline.CreateCode(RC_SECURITY, 'no operator session to sign off');
  Db.StartTx;
  Db.Exec('UPDATE operator_sessions SET ended_at = now() ' +
          ' WHERE token_hash = encode(digest(CAST(:p1 AS text), ''sha256''), ''hex'')', [Ctx.SessionToken]);
  Db.Commit;
  Trace.Add('SIGN-OFF ' + Ctx.OperatorId);
end;

{ ------------------------------------------------------------------------- }
{ Installation and the danger zone                                          }
{ ------------------------------------------------------------------------- }

procedure InstallBank(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
const
  Keys: array[0..12] of string = ('BANK_NAME', 'BANK_CODE', 'COUNTRY', 'BRANCH_CODE', 'BRANCH_NAME',
    'BUSINESS_DATE', 'CARD_BIN', 'CARD_VALIDITY_MONTHS', 'CARD_TXN_LIMIT', 'DEFAULT_OFFLINE_LIMIT',
    'OPR', 'OPR_NAME', 'PWD');
var
  Obj: TJSONObject;
  i: Integer;
  Installed: string;
begin
  Obj := TJSONObject.Create;
  try
    for i := Low(Keys) to High(Keys) do
      Obj.Add(Keys[i], KvGet(Req.F(48), Keys[i]));
    Db.StartTx;
    try
      Installed := Db.ScalarStr('SELECT install_bank(CAST(:p1 AS jsonb))', [Obj.AsJSON], '');
      Db.Commit;
    except
      on E: EDecline do raise;
      on E: Exception do
      begin
        Db.Rollback;
        raise EDecline.CreateCode(RC_INVALID_TXN, CleanDbError(E.Message));
      end;
    end;
  finally
    Obj.Free;
  end;
  Db.StartTx;
  Ctx.Params := LoadParams(Db);
  Db.Rollback;
  Trace.Add(Format('BANK INSTALLED %s "%s" branch %s, business date %s, BIN %s; first ADMIN operator %s',
    [Ctx.Params.BankCode, Ctx.Params.BankName, Ctx.Params.BranchCode, Ctx.Params.BusinessDate,
     Ctx.Params.CardBin, UpperCase(KvGet(Req.F(48), 'OPR'))]));
  Resp.SetField(48, Format('BANK=%s;BRANCH=%s;BANK_STATUS=OPEN;BUSINESS_DATE=%s;OPR=%s',
    [Ctx.Params.BankCode, Ctx.Params.BranchCode, Ctx.Params.BusinessDate, UpperCase(KvGet(Req.F(48), 'OPR'))]));
  LogWarn('bank_installed', ['bank', Ctx.Params.BankCode, 'branch', Ctx.Params.BranchCode, 'name', Ctx.Params.BankName]);
end;

procedure ScrapBank(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Name, Tag: string;
  Moved: Integer;
begin
  if not DangerZoneEnabled then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_TRM,
      'the danger zone is disabled on this server (set CBS_DANGER_ZONE=1 and restart the CBS)');
  Db.StartTx;
  try
    Name := Db.ScalarStr('SELECT scrap_bank(:p1)', [KvGet(Req.F(48), 'CONFIRM')], '');
    Db.Commit;
  except
    on E: Exception do
    begin
      Db.Rollback;
      raise EDecline.CreateCode(RC_INVALID_TXN, CleanDbError(E.Message));
    end;
  end;
  Tag := 'scrapped-' + FormatDateTime('yyyymmdd-hhnnss', Now);
  Moved := ArchiveJournal(Tag);
  Db.StartTx;
  Ctx.Params := LoadParams(Db);
  Db.Rollback;
  Trace.Add(Format('BANK SCRAPPED "%s": every table emptied, number sequences reset, default bank restored (NEW)', [Name]));
  Trace.Add(Format('JOURNAL %d file(s) moved to %s', [Moved, Tag]));
  Resp.SetField(48, 'BANK_STATUS=NEW;JOURNAL_ARCHIVE=' + Tag);
  LogWarn('bank_scrapped', ['name', Name, 'by', Ctx.OperatorId, 'terminal', Req.F(41), 'journal_archive', Tag]);
end;

{ ------------------------------------------------------------------------- }
{ System control                                                            }
{ ------------------------------------------------------------------------- }

procedure SystemStatus(Db: TDb; Resp: TIsoMessage; Trace: TStrings);
var
  Sessions, Customers: Int64;
  Peers: string;
begin
  Db.StartTx;
  Sessions := Db.ScalarInt('SELECT count(*) FROM operator_sessions WHERE ended_at IS NULL ' +
    ' AND last_used_at > now() - make_interval(mins => CAST(:p1 AS integer))', [SESSION_IDLE_MINUTES], 0);
  Customers := Db.ScalarInt('SELECT count(*) FROM customers', [], 0);
  Db.Rollback;
  { the console and the back-office show "Customers" as a quick sanity check }
  Peers := Copy(ConnectionPeers, 1, 300);
  Resp.SetField(48, Format(
    'VERSION=%s;BANK=%s;BRANCH=%s;CARD_BIN=%s;BANK_NAME=%s;BANK_STATUS=%s;BUSINESS_DATE=%s;AUTH=%s;AUTH_REASON=%s;' +
    'STARTED=%s;UPTIME=%d;REQUESTS=%d;CONNS=%d;SESSIONS=%d;CUSTOMERS=%d;LOG_LEVEL=%s;DANGER_ZONE=%s;DB=UP;PEERS=%s',
    [CBS_VERSION, Ctx.Params.BankCode, Ctx.Params.BranchCode, Ctx.Params.CardBin, Ctx.Params.BankName,
     Ctx.Params.BankStatus, Ctx.Params.BusinessDate,
     Ctx.Params.Authorization, Ctx.Params.AuthorizationReason,
     FormatDateTime('yyyy-mm-dd hh:nn:ss', StartedAt), SecondsBetween(Now, StartedAt), RequestCount,
     ConnectionCount, Sessions, Customers, GetLogLevel, BoolToStr(DangerZoneEnabled, 'ON', 'OFF'), Peers]));
  Trace.Add(Format('STATUS bank=%s auth=%s conns=%d', [Ctx.Params.BankStatus, Ctx.Params.Authorization, ConnectionCount]));
end;

procedure TerminalControl(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Tid, Action, Reason, Current, NewStatus: string;
begin
  Tid := UpperCase(Need(Req, 'TID'));
  Action := UpperCase(Need(Req, 'ACTION'));
  Reason := KvGet(Req.F(48), 'REASON');
  if Tid = Req.F(41) then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'a terminal cannot close itself');
  Db.StartTx;
  Current := Db.ScalarStr('SELECT status FROM terminals WHERE terminal_id = :p1 FOR UPDATE', [Tid], '');
  if Current = '' then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'no terminal ' + Tid);
  case Action of
    'CLOSE':
      begin
        if Current <> 'ACTIVE' then
          raise EDecline.CreateCode(RC_INVALID_TXN, 'terminal ' + Tid + ' is ' + Current + ', not ACTIVE');
        NewStatus := 'BLOCKED';
      end;
    'OPEN':
      begin
        if Current <> 'BLOCKED' then
          raise EDecline.CreateCode(RC_INVALID_TXN, 'terminal ' + Tid + ' is ' + Current + ', only a BLOCKED (closed) terminal can be opened');
        NewStatus := 'ACTIVE';
      end;
    'DECOMMISSION':
      begin
        if Current = 'DECOMMISSIONED' then
          raise EDecline.CreateCode(RC_INVALID_TXN, 'terminal ' + Tid + ' is already decommissioned');
        NewStatus := 'DECOMMISSIONED';
      end;
  else
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'ACTION must be OPEN, CLOSE or DECOMMISSION');
  end;
  Db.Exec('UPDATE terminals SET status = :p1, signed_on = (CASE WHEN :p2 THEN signed_on ELSE false END) ' +
          ' WHERE terminal_id = :p3', [NewStatus, NewStatus = 'ACTIVE', Tid]);
  Db.Commit;
  Trace.Add(Format('TERMINAL %s %s -> %s %s', [Tid, Current, NewStatus, Reason]));
  Resp.SetField(48, 'TID=' + Tid + ';STATUS=' + NewStatus);
end;

procedure AuthorizationSwitch(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Mode, Reason, NewValue: string;
begin
  Mode := UpperCase(Need(Req, 'MODE'));
  Reason := Copy(KvGet(Req.F(48), 'REASON'), 1, 150);
  case Mode of
    'STOP':
      begin
        if Reason = '' then
          raise EDecline.CreateCode(RC_FORMAT_ERROR, 'stopping payments needs a REASON=');
        NewValue := 'STOPPED';
      end;
    'RESUME':
      begin
        NewValue := 'OPEN';
        Reason := '-';
      end;
  else
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'MODE must be STOP or RESUME');
  end;
  Db.StartTx;
  Db.Exec('UPDATE bank_parameters SET value = :p1, updated_at = now() WHERE name = ''AUTHORIZATION''', [NewValue]);
  Db.Exec('UPDATE bank_parameters SET value = :p1, updated_at = now() WHERE name = ''AUTHORIZATION_REASON''', [Reason]);
  Db.Commit;
  Ctx.Params.Authorization := NewValue;
  Ctx.Params.AuthorizationReason := Reason;
  if NewValue = 'STOPPED' then
    Trace.Add('AUTHORIZATIONS STOPPED: purchases, cash and transfers now answer 91 (' + Reason + '); reversals still accepted')
  else
    Trace.Add('AUTHORIZATIONS RESUMED');
  Resp.SetField(48, 'AUTH=' + NewValue);
  LogWarn('authorization_switch', ['auth', NewValue, 'reason', Reason, 'by', Ctx.OperatorId]);
end;

procedure LogLevel(Req, Resp: TIsoMessage; Trace: TStrings);
var
  Level, Before: string;
begin
  Level := UpperCase(Need(Req, 'LEVEL'));
  Before := GetLogLevel;
  if not SetLogLevel(Level) then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'LEVEL must be DEBUG, INFO, WARN or ERROR');
  Trace.Add(Format('LOG LEVEL %s -> %s (until the CBS restarts)', [Before, Level]));
  Resp.SetField(48, 'LOG_LEVEL=' + Level);
  LogWarn('log_level_changed', ['from', Before, 'to', Level, 'by', Ctx.OperatorId]);
end;

{ ------------------------------------------------------------------------- }
{ Operators and parameters                                                  }
{ ------------------------------------------------------------------------- }

function ActiveAdminsExcept(Db: TDb; const Opr: string): Int64;
begin
  Result := Db.ScalarInt('SELECT count(*) FROM operators WHERE role = ''ADMIN'' AND status = ''ACTIVE'' ' +
                         '   AND operator_id <> :p1', [Opr], 0);
end;

procedure OperatorMaintenance(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Action, Opr, Name, Role, Pwd, CurRole, CurStatus: string;
  IsAdmin: Boolean;
begin
  Action := UpperCase(Need(Req, 'ACTION'));
  Opr := UpperCase(KvGet(Req.F(48), 'OPR'));
  if Opr = '' then
    Opr := Ctx.OperatorId;
  if Opr = '' then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'field 48 must contain OPR=');
  { No operator = the back-office's own channel, which is behind its own login. }
  IsAdmin := (Ctx.OperatorId = '') or (Ctx.OperatorRole = 'ADMIN');
  if not IsAdmin and ((Action <> 'PASSWORD') or (Opr <> Ctx.OperatorId)) then
    raise EDecline.CreateCode(RC_SECURITY, 'only an ADMIN may maintain other operators; you may change your own password');
  Pwd := KvGet(Req.F(48), 'PWD');
  Name := UpperCase(Copy(KvGet(Req.F(48), 'NAME'), 1, 40));
  Role := UpperCase(KvGet(Req.F(48), 'ROLE'));
  if (Role <> '') and (Role <> 'ADMIN') and (Role <> 'OPERATOR') and (Role <> 'AUDITOR') then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'ROLE must be ADMIN, OPERATOR or AUDITOR');
  if ((Action = 'ADD') or (Action = 'PASSWORD')) and (Length(Pwd) < 8) then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'the password must be at least 8 characters');

  Db.StartTx;
  CurRole := Db.ScalarStr('SELECT role FROM operators WHERE operator_id = :p1', [Opr], '');
  CurStatus := Db.ScalarStr('SELECT status FROM operators WHERE operator_id = :p1', [Opr], '');
  if (Action <> 'ADD') and (CurRole = '') then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'no operator ' + Opr);

  case Action of
    'ADD':
      begin
        if CurRole <> '' then
          raise EDecline.CreateCode(RC_INVALID_TXN, 'operator ' + Opr + ' already exists');
        if Role = '' then
          Role := 'OPERATOR';
        if Name = '' then
          Name := Opr;
        try
          Db.Exec('INSERT INTO operators (operator_id, name, role, password_hash) ' +
                  'VALUES (:p1, :p2, :p3, crypt(CAST(:p4 AS text), gen_salt(''bf'', 8)))', [Opr, Name, Role, Pwd]);
        except
          on E: Exception do
            raise EDecline.CreateCode(RC_FORMAT_ERROR, 'OPR must be 2-8 letters/digits starting with a letter');
        end;
        Trace.Add(Format('OPERATOR %s "%s" added as %s', [Opr, Name, Role]));
      end;
    'ENABLE':
      begin
        Db.Exec('UPDATE operators SET status = ''ACTIVE'', failed_attempts = 0 WHERE operator_id = :p1', [Opr]);
        Trace.Add(Format('OPERATOR %s %s -> ACTIVE', [Opr, CurStatus]));
      end;
    'DISABLE':
      begin
        if Opr = Ctx.OperatorId then
          raise EDecline.CreateCode(RC_INVALID_TXN, 'you cannot disable yourself');
        if (CurRole = 'ADMIN') and (ActiveAdminsExcept(Db, Opr) = 0) then
          raise EDecline.CreateCode(RC_INVALID_TXN, Opr + ' is the last active ADMIN');
        Db.Exec('UPDATE operators SET status = ''DISABLED'' WHERE operator_id = :p1', [Opr]);
        Db.Exec('UPDATE operator_sessions SET ended_at = now() WHERE operator_id = :p1 AND ended_at IS NULL', [Opr]);
        Trace.Add(Format('OPERATOR %s %s -> DISABLED, open sessions ended', [Opr, CurStatus]));
      end;
    'ROLE':
      begin
        if Role = '' then
          raise EDecline.CreateCode(RC_FORMAT_ERROR, 'field 48 must contain ROLE=');
        if (CurRole = 'ADMIN') and (Role <> 'ADMIN') and (ActiveAdminsExcept(Db, Opr) = 0) then
          raise EDecline.CreateCode(RC_INVALID_TXN, Opr + ' is the last active ADMIN');
        Db.Exec('UPDATE operators SET role = :p1 WHERE operator_id = :p2', [Role, Opr]);
        Trace.Add(Format('OPERATOR %s role %s -> %s', [Opr, CurRole, Role]));
      end;
    'PASSWORD':
      begin
        Db.Exec('UPDATE operators SET password_hash = crypt(CAST(:p1 AS text), gen_salt(''bf'', 8)) ' +
                ' WHERE operator_id = :p2', [Pwd, Opr]);
        Trace.Add('OPERATOR ' + Opr + ' password changed');
      end;
  else
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'ACTION must be ADD, ENABLE, DISABLE, ROLE or PASSWORD');
  end;
  Db.Commit;
  Resp.SetField(48, 'OPR=' + Opr + ';ACTION=' + Action);
end;

procedure SetParameter(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Param, Value, Before: string;
  N: Int64;
begin
  Param := UpperCase(Need(Req, 'PARAM'));
  Value := Need(Req, 'VALUE');
  if (Param <> 'CARD_TXN_LIMIT') and (Param <> 'DEFAULT_OFFLINE_LIMIT') and (Param <> 'CARD_VALIDITY_MONTHS') and
     (Param <> 'P2P_TXN_LIMIT') and (Param <> 'P2P_DAILY_LIMIT') then
    raise EDecline.CreateCode(RC_INVALID_TXN, Param + ' cannot be changed after installation ' +
      '(changeable: CARD_TXN_LIMIT, DEFAULT_OFFLINE_LIMIT, CARD_VALIDITY_MONTHS, P2P_TXN_LIMIT, P2P_DAILY_LIMIT)');
  if not IsDigits(Value) then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'VALUE must be a whole number (amounts in minor units)');
  N := StrToInt64(Value);
  if (Param = 'CARD_VALIDITY_MONTHS') and ((N < 1) or (N > 120)) then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'CARD_VALIDITY_MONTHS must be 1..120');
  Db.StartTx;
  Before := Db.ScalarStr('SELECT value FROM bank_parameters WHERE name = :p1', [Param], '');
  Db.Exec('UPDATE bank_parameters SET value = :p1, updated_at = now() WHERE name = :p2', [IntToStr(N), Param]);
  Db.Commit;
  Trace.Add(Format('PARAMETER %s %s -> %d', [Param, Before, N]));
  Resp.SetField(48, Format('PARAM=%s;VALUE=%d;BEFORE=%s', [Param, N, Before]));
end;

procedure HandleSystemAdmin(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
begin
  case Req.F(3) of
    '900000': InstallBank(Db, Req, Resp, Trace);
    '909000': ScrapBank(Db, Req, Resp, Trace);
    '990000': SignOn(Db, Req, Resp, Trace);
    '991000': SignOff(Db, Trace);
    '992000': SystemStatus(Db, Resp, Trace);
    '993000': TerminalControl(Db, Req, Resp, Trace);
    '994000': AuthorizationSwitch(Db, Req, Resp, Trace);
    '995000': LogLevel(Req, Resp, Trace);
    '997000': OperatorMaintenance(Db, Req, Resp, Trace);
    '998000': SetParameter(Db, Req, Resp, Trace);
  end;
end;

{ ------------------------------------------------------------------------- }
{ Audit                                                                     }
{ ------------------------------------------------------------------------- }

{ The session token is in every console message; the audit row already
  names the operator, so the (masked) token is just noise there. }
function WithoutSession(const F48: string): string;
var
  Parts: TStringArray;
  i: Integer;
begin
  Result := '';
  Parts := F48.Split([';']);
  for i := 0 to High(Parts) do
    if UpperCase(Copy(Parts[i], 1, 4)) <> 'SES=' then
    begin
      if Result <> '' then
        Result := Result + ';';
      Result := Result + Parts[i];
    end;
end;

procedure WriteAudit(Db: TDb; Req, Resp: TIsoMessage; const Outcome: string);
var
  Detail, Opr: string;
  i: Integer;
const
  Shown: array[0..6] of Integer = (2, 4, 41, 48, 90, 102, 103);
begin
  Detail := '';
  for i := Low(Shown) to High(Shown) do
    if Req.Has(Shown[i]) and ((Shown[i] <> 41) or (Req.MTI = '0400')) then
      if Shown[i] = 48 then
        Detail := Detail + WithoutSession(MaskedValue(48, Req.F(48))) + ' '
      else
        Detail := Detail + Format('f%d=%s ', [Shown[i], Trim(MaskedValue(Shown[i], Req.Raw(Shown[i])))]);
  if Outcome <> '' then
    Detail := Detail + '| ' + Outcome;
  Opr := Ctx.OperatorId;
  if (Opr = '') and (Req.F(3) = '990000') then
    Opr := Copy(UpperCase(KvGet(Req.F(48), 'OPR')), 1, 8);
  try
    Db.StartTx;
    Db.Exec('INSERT INTO audit_log (business_date, operator_id, terminal_id, mti, processing_code, action, detail, response_code) ' +
            'VALUES (CAST(NULLIF(:p1, '''') AS date), NULLIF(:p2, ''''), NULLIF(:p3, ''''), :p4, NULLIF(:p5, ''''), :p6, :p7, NULLIF(:p8, ''''))',
      [Ctx.Params.BusinessDate, Opr, Copy(Req.F(41), 1, 8), Req.MTI, Copy(Req.F(3), 1, 6),
       ActionName(Req.MTI, Req.F(3)), Copy(Detail, 1, 400), Resp.F(39)]);
    Db.Commit;
  except
    on E: Exception do
    begin
      Db.Rollback;
      LogWarn('audit_write_failed', ['error', E.Message]);
    end;
  end;
end;

end.
