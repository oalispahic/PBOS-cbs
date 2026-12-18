unit ConCmds;

{ The operator console's transaction codes.

  Like CICS on a mainframe, every function has a four-letter transaction
  code (ACCT, XFER, SYST ...) and, for people who don't speak mainframe, a
  plain alias (account, transfer, status ...). Each command declares its
  input fields once; the line mode prompts for missing ones and the
  full-screen mode draws them as a form, so both front-ends share one table.

  Two kinds of command:
    inquiry   reads the database through the read-only role (pbos_backoffice)
    action    becomes an ISO 8583 message to the CBS, which validates, posts,
              audits and logs it; the console shows the core's own trace }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils;

type
  TFieldDef = record
    Key: string;
    Prompt: string;
    Default: string;
    Required: Boolean;
    Secret: Boolean;
  end;

  TCmdProc = procedure(A: TStringList; O: TStrings);

  TCommand = record
    Code: string;
    Alias: string;
    Groups: string;    { menu groups it appears in, e.g. '1,5' }
    Title: string;
    Msg: string;       { what it sends: '0600/910000', 'READ-ONLY DB', ... }
    Help: string;
    Fields: array of TFieldDef;
    Proc: TCmdProc;
    Signon: Boolean;
  end;

  TMenuGroup = record
    Key: string;
    Title: string;
    Desc: string;
  end;

  TSecretPrompt = function(const Prompt: string): string;

var
  Commands: array of TCommand;
  MenuGroups: array of TMenuGroup;
  LastOk: Boolean = True;
  LastStatus: string = '';
  BankName: string = '';
  BankStatus: string = '';
  BusinessDate: string = '';
  { Set by the front-end: how to ask for a password in the middle of a command. }
  SecretPrompt: TSecretPrompt = nil;
  QuitRequested: Boolean = False;

function FindCommand(const Name: string): Integer;
procedure SplitLine(const Line: string; out Cmd: string; Named, Positional: TStringList);
procedure BindArgs(Idx: Integer; Named, Positional: TStringList);
function FirstMissing(Idx: Integer; A: TStringList): Integer;
procedure RunCommand(Idx: Integer; A: TStringList; O: TStrings);
procedure RefreshBankInfo;
procedure SignOffQuietly;
function MoneyStr(Minor: Int64): string;

implementation

uses sqldb, DateUtils, Iso8583, KvData, ConLink;

{ ------------------------------------------------------------------------- }
{ Formatting                                                                }
{ ------------------------------------------------------------------------- }

function MoneyStr(Minor: Int64): string;
var
  Whole, Frac: Int64;
  W: string;
  i: Integer;
begin
  Whole := Abs(Minor) div 100;
  Frac := Abs(Minor) mod 100;
  W := IntToStr(Whole);
  i := Length(W) - 3;
  while i > 0 do
  begin
    Insert(',', W, i + 1);
    Dec(i, 3);
  end;
  Result := W + '.' + Format('%.2d', [Frac]);
  if Minor < 0 then
    Result := '-' + Result;
end;

function SignedMoney(Minor: Int64): string;
begin
  Result := MoneyStr(Minor);
  if Minor > 0 then
    Result := '+' + Result;
end;

function Pad(const S: string; W: Integer): string;
begin
  Result := Copy(S, 1, W);
  while Length(Result) < W do
    Result := Result + ' ';
end;

function PadL(const S: string; W: Integer): string;
begin
  Result := S;
  while Length(Result) < W do
    Result := ' ' + Result;
end;

{ "  Label ......... value" }
procedure Line(O: TStrings; const L, V: string);
var
  S: string;
begin
  S := '  ' + L + ' ';
  while Length(S) < 20 do
    S := S + '.';
  O.Add(S + ' ' + V);
end;

procedure Heading(O: TStrings; const S: string);
begin
  O.Add('');
  O.Add(' ' + S);
end;

{ Rows are tab-separated; RightCols lists 1-based columns to right-align. }
procedure Grid(O: TStrings; const Headers: array of string; Rows: TStringList; const RightCols: array of Integer);
var
  Widths: array of Integer;
  Cells: TStringArray;
  i, r, c: Integer;
  S: string;

  function IsRight(Col: Integer): Boolean;
  var
    k: Integer;
  begin
    Result := False;
    for k := Low(RightCols) to High(RightCols) do
      if RightCols[k] = Col + 1 then
        Exit(True);
  end;

  function Cell(const V: string; Col: Integer): string;
  begin
    if IsRight(Col) then
      Result := PadL(V, Widths[Col])
    else
      Result := Pad(V, Widths[Col]);
  end;

begin
  SetLength(Widths, Length(Headers));
  for i := 0 to High(Headers) do
    Widths[i] := Length(Headers[i]);
  for r := 0 to Rows.Count - 1 do
  begin
    Cells := Rows[r].Split([#9]);
    for c := 0 to High(Cells) do
      if (c <= High(Widths)) and (Length(Cells[c]) > Widths[c]) then
        Widths[c] := Length(Cells[c]);
  end;
  S := ' ';
  for i := 0 to High(Headers) do
    S := S + ' ' + Cell(Headers[i], i);
  O.Add(TrimRight(S));
  S := ' ';
  for i := 0 to High(Headers) do
    S := S + ' ' + StringOfChar('-', Widths[i]);
  O.Add(S);
  for r := 0 to Rows.Count - 1 do
  begin
    Cells := Rows[r].Split([#9]);
    S := ' ';
    for c := 0 to High(Headers) do
      if c <= High(Cells) then
        S := S + ' ' + Cell(Cells[c], c)
      else
        S := S + ' ' + Cell('', c);
    O.Add(TrimRight(S));
  end;
  if Rows.Count = 0 then
    O.Add('  (none)');
end;

function J(const Cells: array of string): string;
var
  i: Integer;
begin
  Result := '';
  for i := 0 to High(Cells) do
  begin
    if i > 0 then
      Result := Result + #9;
    Result := Result + Cells[i];
  end;
end;

function ToMinor(const S: string): Int64;
var
  T, Whole, Frac: string;
  P: Integer;
begin
  T := StringReplace(Trim(S), ',', '.', []);
  P := Pos('.', T);
  if P > 0 then
  begin
    Whole := Copy(T, 1, P - 1);
    Frac := Copy(T, P + 1, MaxInt);
  end
  else
  begin
    Whole := T;
    Frac := '';
  end;
  if (Whole = '') or not IsDigits(Whole) or (Length(Frac) > 2) or ((Frac <> '') and not IsDigits(Frac)) or
     (Length(Whole) > 10) then
    raise EConsole.Create('INVALID AMOUNT "' + S + '" (USE 12.50)');
  while Length(Frac) < 2 do
    Frac := Frac + '0';
  Result := StrToInt64(Whole) * 100 + StrToInt64(Frac);
end;

function Arg(A: TStringList; const Key: string): string;
begin
  Result := Trim(A.Values[Key]);
end;

function IntArg(A: TStringList; const Key: string; Default: Integer): Integer;
begin
  Result := StrToIntDef(Arg(A, Key), Default);
  if Result < 1 then
    Result := Default;
  if Result > 500 then
    Result := 500;
end;

{ ------------------------------------------------------------------------- }
{ Read-only database access                                                 }
{ ------------------------------------------------------------------------- }

procedure NeedDb;
begin
  if not DbAvailable then
    raise EConsole.Create('DATABASE NOT REACHABLE (read-only inquiries unavailable)');
end;

{ Runs a query in its own read-only transaction; the caller frees Q, then
  calls DoneQuery. }
function Query(const SQL: string; const Params: array of const): TSQLQuery;
begin
  NeedDb;
  ConsoleDb.StartTx;
  try
    Result := ConsoleDb.Open(SQL, Params);
  except
    ConsoleDb.Rollback;
    raise;
  end;
end;

procedure DoneQuery(Q: TSQLQuery);
begin
  Q.Free;
  ConsoleDb.Rollback;
end;

function ScalarS(const SQL: string; const Params: array of const): string;
var
  Q: TSQLQuery;
begin
  Q := Query(SQL, Params);
  try
    if Q.EOF or Q.Fields[0].IsNull then
      Result := ''
    else
      Result := Q.Fields[0].AsString;
  finally
    DoneQuery(Q);
  end;
end;

procedure RefreshBankInfo;
var
  Q: TSQLQuery;
begin
  if not DbAvailable then
    Exit;
  try
    Q := Query('SELECT (SELECT name FROM bank LIMIT 1), ' +
               ' (SELECT value FROM bank_parameters WHERE name = ''BANK_STATUS''), ' +
               ' (SELECT value FROM bank_parameters WHERE name = ''BUSINESS_DATE'')', []);
    try
      BankName := Q.Fields[0].AsString;
      BankStatus := Q.Fields[1].AsString;
      BusinessDate := Q.Fields[2].AsString;
    finally
      DoneQuery(Q);
    end;
  except
    ConsoleDb.Disconnect;
  end;
end;

{ An account by full number or by the last digits, as long as they are unique. }
function ResolveAccount(const Input: string): string;
var
  Q: TSQLQuery;
  S: string;
begin
  S := UpperCase(StringReplace(Trim(Input), ' ', '', [rfReplaceAll]));
  if S = '' then
    raise EConsole.Create('ACCOUNT REQUIRED');
  if Length(S) >= 10 then
    if ScalarS('SELECT account_number FROM accounts WHERE account_number = :p1', [S]) <> '' then
      Exit(S);
  Q := Query('SELECT account_number FROM accounts WHERE account_number LIKE ''%'' || :p1 ORDER BY account_id LIMIT 3', [S]);
  try
    if Q.EOF then
      raise EConsole.Create('NO ACCOUNT MATCHES "' + S + '"');
    Result := Q.Fields[0].AsString;
    Q.Next;
    if not Q.EOF then
      raise EConsole.Create('"' + S + '" MATCHES MORE THAN ONE ACCOUNT: GIVE MORE DIGITS');
  finally
    DoneQuery(Q);
  end;
end;

{ ------------------------------------------------------------------------- }
{ Talking to the core                                                       }
{ ------------------------------------------------------------------------- }

var
  PendingTrace: string = '';

{ Sends a request, prints what went out and what came back, remembers the
  core's trace for ShowTrace. The caller frees the response. }
function Send(Req: TIsoMessage; const What: string; O: TStrings): TIsoMessage;
var
  Rc, Reason: string;
  T: TCoreTrace;
  Lines: TStringList;
  i: Integer;
begin
  O.Add(Format(' >> %s %s %s   STAN %s  RRN %s', [Req.MTI, Req.F(3), What, Req.F(11), Req.F(37)]));
  try
    Result := CoreRequest(Req);
  finally
    Req.Free;
  end;
  Rc := Result.F(39);
  T := CoreTraceFor(Result.F(41), Result.F(11));
  PendingTrace := T.Lines;
  Reason := '';
  Lines := TStringList.Create;
  try
    Lines.Text := T.Lines;
    for i := 0 to Lines.Count - 1 do
      if (Copy(Lines[i], 1, 8) = 'DECLINE ') or (Copy(Lines[i], 1, 13) = 'SYSTEM ERROR ') then
        Reason := Lines[i];
  finally
    Lines.Free;
  end;
  if T.ElapsedUs >= 0 then
    O.Add(Format(' << %s RC %s %s   (%.1f ms in the CBS)', [Result.MTI, Rc, ResponseText(Rc), T.ElapsedUs / 1000]))
  else
    O.Add(Format(' << %s RC %s %s', [Result.MTI, Rc, ResponseText(Rc)]));
  LastOk := Rc = '00';
  if LastOk then
    LastStatus := 'RC 00 ' + What + ' APPROVED'
  else
  begin
    LastStatus := 'RC ' + Rc + ' ' + ResponseText(Rc);
    if Reason <> '' then
    begin
      i := Pos(': ', Reason);
      if i > 0 then
        LastStatus := LastStatus + ': ' + UpperCase(Copy(Reason, i + 2, 200));
    end;
    { an expired or unknown session: forget it, so the operator signs on again }
    if (Rc = '63') and (Pos('MAY NOT DO', LastStatus) = 0) and (Pos('ONLY AN ADMIN', LastStatus) = 0) then
    begin
      Session.Token := '';
      Session.OperatorId := '';
      Session.Role := '';
    end;
  end;
end;

procedure ShowTrace(O: TStrings);
var
  Lines: TStringList;
  i: Integer;
begin
  if PendingTrace = '' then
    Exit;
  Lines := TStringList.Create;
  try
    Lines.Text := PendingTrace;
    O.Add('');
    O.Add(' CBS TRACE (what the core did)');
    for i := 0 to Lines.Count - 1 do
      O.Add('   ' + Lines[i]);
  finally
    Lines.Free;
  end;
  PendingTrace := '';
end;

{ Sends, prints the result's field 48 pairs, the trace, frees. }
procedure SendAndShow(Req: TIsoMessage; const What: string; O: TStrings);
var
  R: TIsoMessage;
  Pairs: TStringArray;
  i: Integer;
begin
  R := Send(Req, What, O);
  try
    if LastOk then
    begin
      if R.Has(2) then Line(O, 'Card number (PAN)', R.F(2));
      if R.Has(102) then Line(O, 'Account', R.F(102));
      if R.Has(38) then Line(O, 'Auth code', R.F(38));
      if R.Has(54) then
        Line(O, 'Balance', MoneyStr(StrToInt64Def(Copy(R.F(54), 9, 12), 0) * (1 - 2 * Ord(Copy(R.F(54), 8, 1) = 'D'))) + ' BAM');
      if R.Has(48) then
      begin
        Pairs := MaskedValue(48, R.F(48)).Split([';']);
        for i := 0 to High(Pairs) do
          if Pos('=', Pairs[i]) > 0 then
            Line(O, Copy(Pairs[i], 1, Pos('=', Pairs[i]) - 1), Copy(Pairs[i], Pos('=', Pairs[i]) + 1, MaxInt));
      end;
    end;
    ShowTrace(O);
  finally
    R.Free;
  end;
end;

function Admin(const ProcCode, F48: string): TIsoMessage;
begin
  Result := NewRequest('0600', ProcCode);
  if F48 <> '' then
    Result.SetField(48, F48);
end;

{ ------------------------------------------------------------------------- }
{ Session                                                                   }
{ ------------------------------------------------------------------------- }

procedure CmdSignOn(A: TStringList; O: TStrings);
var
  R: TIsoMessage;
begin
  if Session.Token <> '' then
    SignOffQuietly;
  R := Send(Admin('990000', Kv(['OPR', UpperCase(Arg(A, 'OPR')), 'PWD', A.Values['PWD']])), 'SIGN-ON', O);
  try
    if LastOk then
    begin
      Session.Token := KvGet(R.F(48), 'SES');
      Session.OperatorId := KvGet(R.F(48), 'OPR');
      Session.Name := KvGet(R.F(48), 'NAME');
      Session.Role := KvGet(R.F(48), 'ROLE');
      O.Add('');
      O.Add(Format(' SIGNED ON: %s (%s), ROLE %s.  BANK %s, BUSINESS DATE %s',
        [Session.OperatorId, Session.Name, Session.Role, KvGet(R.F(48), 'BANK'), KvGet(R.F(48), 'BUSINESS_DATE')]));
      O.Add(' SESSION ENDS AFTER 60 IDLE MINUTES.  TYPE HELP FOR TRANSACTION CODES.');
      LastStatus := 'SIGNED ON AS ' + Session.OperatorId + ' (' + Session.Role + ')';
    end;
  finally
    R.Free;
  end;
  PendingTrace := '';
end;

procedure SignOffQuietly;
var
  R: TIsoMessage;
begin
  if Session.Token = '' then
    Exit;
  try
    R := CoreRequest(Admin('991000', ''));
    R.Free;
  except
  end;
  Session.Token := '';
  Session.OperatorId := '';
  Session.Role := '';
  Session.Name := '';
end;

procedure CmdSignOff(A: TStringList; O: TStrings);
begin
  if Session.Token = '' then
    raise EConsole.Create('NOT SIGNED ON');
  SendAndShow(Admin('991000', ''), 'SIGN-OFF', O);
  Session.Token := '';
  Session.OperatorId := '';
  Session.Role := '';
  LastStatus := 'SIGNED OFF';
end;

procedure CmdExit(A: TStringList; O: TStrings);
begin
  QuitRequested := True;
  LastOk := True;
  LastStatus := '';
end;

procedure CmdHelp(A: TStringList; O: TStrings);
var
  i, g, k: Integer;
  Code: string;
begin
  Code := Arg(A, 'CODE');
  if Code <> '' then
  begin
    i := FindCommand(Code);
    if i < 0 then
      raise EConsole.Create('NO SUCH TRANSACTION CODE: ' + UpperCase(Code));
    O.Add(Format(' %s  (%s)  %s', [Commands[i].Code, Commands[i].Alias, Commands[i].Title]));
    O.Add('   Sends:   ' + Commands[i].Msg);
    O.Add('   ' + Commands[i].Help);
    if Length(Commands[i].Fields) > 0 then
    begin
      O.Add('');
      O.Add('   Fields, in positional order (or KEY=value):');
      for k := 0 to High(Commands[i].Fields) do
        with Commands[i].Fields[k] do
          O.Add(Format('     %-22s %-30s %s', [Key + BoolToStr(Required, ' *', ''), Prompt,
            BoolToStr(Default <> '', 'default ' + Default, '')]));
      O.Add('     (* = required; the console asks for whatever is missing)');
    end;
    LastOk := True;
    LastStatus := 'HELP ' + Commands[i].Code;
    Exit;
  end;
  O.Add(' MAREX OPERATOR CONSOLE: TRANSACTION CODES   (HELP <code> for details)');
  for g := 0 to High(MenuGroups) do
  begin
    O.Add('');
    O.Add(' ' + MenuGroups[g].Title);
    for i := 0 to High(Commands) do
      if Pos(MenuGroups[g].Key, ',' + Commands[i].Groups + ',') > 0 then
        O.Add(Format('   %-5s %-13s %s', [Commands[i].Code, LowerCase(Commands[i].Alias), Commands[i].Title]));
  end;
  O.Add('');
  O.Add(' Type a code (or its alias) and its fields, e.g.   XFER 0192 0205 12.50 PIZZA');
  O.Add(' Accounts may be given by their last digits.  Amounts in BAM, e.g. 12.50.');
  LastOk := True;
  LastStatus := '';
end;

{ ------------------------------------------------------------------------- }
{ Inquiries (read-only database)                                            }
{ ------------------------------------------------------------------------- }

procedure CmdBank(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT bank_code, name, country, base_currency, currency_numeric FROM bank LIMIT 1', []);
    try
      if not Q.EOF then
      begin
        O.Add(' BANK ' + Q.Fields[0].AsString + '  ' + Q.Fields[1].AsString);
        Line(O, 'Country', Q.Fields[2].AsString);
        Line(O, 'Currency', Q.Fields[3].AsString + ' (ISO 4217 ' + Q.Fields[4].AsString + ')');
      end;
    finally
      DoneQuery(Q);
    end;
    Q := Query('SELECT (SELECT count(*) FROM customers), (SELECT count(*) FROM accounts WHERE account_class = ''CUSTOMER''), ' +
               ' (SELECT count(*) FROM cards), (SELECT count(*) FROM terminals), ' +
               ' (SELECT COALESCE(sum(amount), 0)::bigint FROM ledger_entries), (SELECT count(*) FROM v_reconciliation WHERE difference <> 0)', []);
    try
      Line(O, 'Customers', Q.Fields[0].AsString + '   accounts ' + Q.Fields[1].AsString + '   cards ' +
        Q.Fields[2].AsString + '   terminals ' + Q.Fields[3].AsString);
      if (Q.Fields[4].AsLargeInt = 0) and (Q.Fields[5].AsLargeInt = 0) then
        Line(O, 'Books', 'BALANCED (ledger sums to 0.00, no reconciliation breaks)')
      else
        Line(O, 'Books', Format('*** OUT OF BALANCE: ledger total %s, %d break(s)',
          [MoneyStr(Q.Fields[4].AsLargeInt), Q.Fields[5].AsLargeInt]));
    finally
      DoneQuery(Q);
    end;

    Heading(O, 'BRANCHES');
    Q := Query('SELECT branch_code, name, status FROM branches ORDER BY 1', []);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['CODE', 'NAME', 'STATUS'], Rows, []);

    Heading(O, 'PARAMETERS (bank_parameters)');
    Rows.Clear;
    Q := Query('SELECT name, value, to_char(updated_at, ''YYYY-MM-DD HH24:MI'') FROM bank_parameters ORDER BY name', []);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['NAME', 'VALUE', 'CHANGED'], Rows, []);
    O.Add('  Amounts are in minor units (fening): 2000 = 20.00 BAM.');

    Heading(O, 'GENERAL LEDGER');
    Rows.Clear;
    Q := Query('SELECT account_number, gl_nature, title, balance FROM v_account_overview ' +
               ' WHERE account_class = ''GL'' ORDER BY account_number', []);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, MoneyStr(Q.Fields[3].AsLargeInt)]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['ACCOUNT', 'NATURE', 'TITLE', 'BALANCE'], Rows, [4]);
    O.Add('  Sign convention: + credit, - debit (asset accounts normally show minus).');
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'BANK INQUIRY';
end;

procedure CustomerDetail(const Cif: string; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Q := Query('SELECT cif, first_name || '' '' || last_name, branch_code, status, to_char(created_at, ''YYYY-MM-DD''), ' +
             '       COALESCE((SELECT ''@'' || pa.alias FROM payment_aliases pa ' +
             '                  WHERE pa.customer_id = c.customer_id AND pa.status = ''ACTIVE''), ''(none)'') ' +
             '  FROM customers c WHERE cif = :p1', [Cif]);
  try
    O.Add(' CUSTOMER ' + Q.Fields[0].AsString + '  ' + Q.Fields[1].AsString);
    Line(O, 'Payment tag', Q.Fields[5].AsString);
    Line(O, 'Branch', Q.Fields[2].AsString);
    Line(O, 'Status', Q.Fields[3].AsString);
    Line(O, 'Customer since', Q.Fields[4].AsString);
  finally
    DoneQuery(Q);
  end;
  Rows := TStringList.Create;
  try
    Heading(O, 'ACCOUNTS');
    Q := Query('SELECT a.account_number, a.title, a.status, COALESCE(b.posted_balance, 0) FROM accounts a ' +
               '  LEFT JOIN account_balances b ON b.account_id = a.account_id ' +
               ' WHERE a.customer_id = (SELECT customer_id FROM customers WHERE cif = :p1) ORDER BY a.account_id', [Cif]);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Copy(Q.Fields[1].AsString, 1, 30), Q.Fields[2].AsString,
          MoneyStr(Q.Fields[3].AsLargeInt)]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['ACCOUNT', 'TITLE', 'STATUS', 'BALANCE'], Rows, [4]);

    Heading(O, 'CARDS');
    Rows.Clear;
    Q := Query('SELECT k.pan, COALESCE(k.uid, ''''), k.status, k.expiry, a.account_number FROM cards k ' +
               '  JOIN accounts a ON a.account_id = k.account_id ' +
               ' WHERE a.customer_id = (SELECT customer_id FROM customers WHERE cif = :p1) ORDER BY k.card_id', [Cif]);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([MaskPan(Q.Fields[0].AsString), Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
          Q.Fields[4].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['CARD', 'RFID UID', 'STATUS', 'EXP', 'ACCOUNT'], Rows, []);
  finally
    Rows.Free;
  end;
end;

procedure CmdCustomer(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
  S, OnlyCif: string;
begin
  S := Arg(A, 'QUERY');
  Rows := TStringList.Create;
  try
    Q := Query('SELECT c.cif, c.first_name || '' '' || c.last_name, c.branch_code, c.status, count(a.account_id), ' +
               '       COALESCE(sum(b.posted_balance), 0)::bigint ' +
               '  FROM customers c LEFT JOIN accounts a ON a.customer_id = c.customer_id ' +
               '  LEFT JOIN account_balances b ON b.account_id = a.account_id ' +
               ' WHERE (:p1 = '''' OR c.cif = lpad(:p2, 8, ''0'') OR (c.first_name || '' '' || c.last_name) ILIKE ''%'' || :p3 || ''%'' ' +
               '        OR c.customer_id IN (SELECT customer_id FROM payment_aliases ' +
               '                              WHERE status = ''ACTIVE'' AND alias = lower(ltrim(:p4, ''@'')))) ' +
               ' GROUP BY c.customer_id ORDER BY c.cif LIMIT 200', [S, S, S, S]);
    try
      while not Q.EOF do
      begin
        OnlyCif := Q.Fields[0].AsString;
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
          Q.Fields[4].AsString, MoneyStr(Q.Fields[5].AsLargeInt)]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    if (S <> '') and (Rows.Count = 1) then
      CustomerDetail(OnlyCif, O)
    else
    begin
      O.Add(Format(' CUSTOMERS%s: %d', [BoolToStr(S <> '', ' MATCHING "' + S + '"', ''), Rows.Count]));
      Grid(O, ['CIF', 'NAME', 'BR', 'STATUS', 'ACCTS', 'TOTAL'], Rows, [5, 6]);
      if Rows.Count > 1 then
        O.Add('  CUST <cif> shows one customer with accounts and cards.');
    end;
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'CUSTOMER INQUIRY';
end;

procedure ShowEntries(const AccountNumber: string; Limit: Integer; Chronological: Boolean; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
  First, Last: Boolean;
  Opening, Closing: Int64;
  k: Integer;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT e.entry_id, to_char(e.business_date, ''YYYY-MM-DD''), to_char(e.created_at, ''HH24:MI:SS''), ' +
               '       e.amount, e.balance_after, t.transaction_id, COALESCE(t.narrative, t.tx_type) ' +
               '  FROM ledger_entries e JOIN transactions t ON t.transaction_id = e.transaction_id ' +
               ' WHERE e.account_id = (SELECT account_id FROM accounts WHERE account_number = :p1) ' +
               ' ORDER BY e.entry_id DESC LIMIT :p2', [AccountNumber, Limit]);
    Opening := 0;
    Closing := 0;
    First := True;
    try
      while not Q.EOF do
      begin
        if First then
          Closing := Q.Fields[4].AsLargeInt;
        Opening := Q.Fields[4].AsLargeInt - Q.Fields[3].AsLargeInt;
        First := False;
        Rows.Add(J([Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[5].AsString,
          Copy(Q.Fields[6].AsString, 1, 28), SignedMoney(Q.Fields[3].AsLargeInt), MoneyStr(Q.Fields[4].AsLargeInt)]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Last := Rows.Count > 0;
    if Chronological then
    begin
      { newest-first from the query -> oldest-first for a statement }
      for k := 0 to (Rows.Count div 2) - 1 do
        Rows.Exchange(k, Rows.Count - 1 - k);
      if Last then
        O.Add('  Opening balance ' + MoneyStr(Opening));
    end;
    Grid(O, ['BUS.DATE', 'TIME', 'TX', 'NARRATIVE', 'AMOUNT', 'BALANCE'], Rows, [3, 5, 6]);
    if Chronological and Last then
      O.Add('  Closing balance ' + MoneyStr(Closing));
  finally
    Rows.Free;
  end;
end;

procedure AccountHeader(const AccountNumber: string; O: TStrings);
var
  Q: TSQLQuery;
begin
  Q := Query('SELECT account_number, account_class, COALESCE(gl_nature, ''''), title, currency, status, branch_code, ' +
             '       to_char(opened_at, ''YYYY-MM-DD''), COALESCE(cif, ''''), COALESCE(first_name || '' '' || last_name, ''''), balance ' +
             '  FROM v_account_overview WHERE account_number = :p1', [AccountNumber]);
  try
    O.Add(' ACCOUNT ' + Q.Fields[0].AsString + '  ' + Q.Fields[3].AsString);
    if Q.Fields[1].AsString = 'GL' then
      Line(O, 'Class', 'GL (internal), nature ' + Q.Fields[2].AsString)
    else
      Line(O, 'Owner', 'CIF ' + Q.Fields[8].AsString + '  ' + Q.Fields[9].AsString);
    Line(O, 'Status', Q.Fields[5].AsString + '   branch ' + Q.Fields[6].AsString + '   opened ' + Q.Fields[7].AsString);
    Line(O, 'Balance', MoneyStr(Q.Fields[10].AsLargeInt) + ' ' + Q.Fields[4].AsString);
  finally
    DoneQuery(Q);
  end;
end;

procedure CmdAccount(A: TStringList; O: TStrings);
var
  Acct: string;
begin
  Acct := ResolveAccount(Arg(A, 'ACCOUNT'));
  AccountHeader(Acct, O);
  Heading(O, 'LAST 10 LEDGER ENTRIES (newest first)');
  ShowEntries(Acct, 10, False, O);
  O.Add('  STMT ' + Acct + ' <n> prints a statement.');
  LastOk := True;
  LastStatus := 'ACCOUNT INQUIRY ' + Acct;
end;

procedure CmdStatement(A: TStringList; O: TStrings);
var
  Acct: string;
  N: Integer;
begin
  Acct := ResolveAccount(Arg(A, 'ACCOUNT'));
  N := IntArg(A, 'COUNT', 30);
  AccountHeader(Acct, O);
  Heading(O, Format('STATEMENT: LAST %d ENTRIES (oldest first)', [N]));
  ShowEntries(Acct, N, True, O);
  LastOk := True;
  LastStatus := 'STATEMENT ' + Acct;
end;

{ Cards by full PAN, RFID UID or the last four digits of the PAN. }
procedure CardRows(const S: string; Rows: TStringList);
var
  Q: TSQLQuery;
begin
  Q := Query('SELECT k.card_id, k.pan, COALESCE(k.uid, ''''), k.cardholder_name, k.expiry, k.status, ' +
             '       COALESCE(k.status_reason, ''''), a.account_number, to_char(k.issued_at, ''YYYY-MM-DD'') ' +
             '  FROM cards k JOIN accounts a ON a.account_id = k.account_id ' +
             ' WHERE k.pan = :p1 OR k.uid = upper(:p2) OR right(k.pan, 4) = :p3 ORDER BY k.card_id', [S, S, S]);
  try
    while not Q.EOF do
    begin
      Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
        Q.Fields[4].AsString, Q.Fields[5].AsString, Q.Fields[6].AsString, Q.Fields[7].AsString, Q.Fields[8].AsString]));
      Q.Next;
    end;
  finally
    DoneQuery(Q);
  end;
end;

function ResolveCardPan(const Input: string): string;
var
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    CardRows(Trim(Input), Rows);
    if Rows.Count = 0 then
      raise EConsole.Create('NO CARD MATCHES "' + Input + '" (GIVE PAN, RFID UID OR LAST 4 DIGITS)');
    if Rows.Count > 1 then
      raise EConsole.Create('"' + Input + '" MATCHES MORE THAN ONE CARD: GIVE THE FULL PAN OR UID');
    Result := Rows[0].Split([#9])[1];
  finally
    Rows.Free;
  end;
end;

procedure CmdCard(A: TStringList; O: TStrings);
var
  Rows, Tx: TStringList;
  C: TStringArray;
  i: Integer;
  Q: TSQLQuery;
begin
  Rows := TStringList.Create;
  Tx := TStringList.Create;
  try
    CardRows(Arg(A, 'CARD'), Rows);
    if Rows.Count = 0 then
      raise EConsole.Create('NO CARD MATCHES "' + Arg(A, 'CARD') + '"');
    if Rows.Count > 1 then
    begin
      for i := 0 to Rows.Count - 1 do
      begin
        C := Rows[i].Split([#9]);
        Rows[i] := J([MaskPan(C[1]), C[2], C[3], C[5], C[7]]);
      end;
      Grid(O, ['CARD', 'UID', 'NAME', 'STATUS', 'ACCOUNT'], Rows, []);
    end
    else
    begin
      C := Rows[0].Split([#9]);
      O.Add(' CARD ' + MaskPan(C[1]) + '  ' + C[3]);
      Line(O, 'RFID / NFC UID', C[2]);
      Line(O, 'Status', C[5] + BoolToStr(C[6] <> '', '  (' + C[6] + ')', ''));
      Line(O, 'Expiry (YYMM)', C[4]);
      Line(O, 'Account', C[7]);
      Line(O, 'Issued', C[8]);
      Heading(O, 'LAST 10 TRANSACTIONS WITH THIS CARD');
      Q := Query('SELECT transaction_id, to_char(received_at, ''MM-DD HH24:MI''), COALESCE(terminal_id, ''''), tx_type, ' +
                 '       amount, status, response_code FROM transactions WHERE card_id = :p1 ' +
                 ' ORDER BY transaction_id DESC LIMIT 10', [StrToInt64(C[0])]);
      try
        while not Q.EOF do
        begin
          Tx.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
            MoneyStr(Q.Fields[4].AsLargeInt), Q.Fields[5].AsString, Q.Fields[6].AsString]));
          Q.Next;
        end;
      finally
        DoneQuery(Q);
      end;
      Grid(O, ['TX', 'TIME', 'TERMINAL', 'TYPE', 'AMOUNT', 'STATUS', 'RC'], Tx, [1, 5]);
    end;
  finally
    Rows.Free;
    Tx.Free;
  end;
  LastOk := True;
  LastStatus := 'CARD INQUIRY';
end;

procedure CmdTerminal(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
  Tid: string;
begin
  Tid := UpperCase(Arg(A, 'TID'));
  Rows := TStringList.Create;
  try
    if Tid = '' then
    begin
      Q := Query('SELECT terminal_id, terminal_class, COALESCE(merchant_id, ''''), status, ' +
                 '  CASE WHEN signed_on THEN ''YES'' ELSE ''NO'' END, offline_limit, ' +
                 '  COALESCE(to_char(last_seen_at, ''MM-DD HH24:MI''), ''never'') ' +
                 '  FROM terminals ORDER BY terminal_class, terminal_id', []);
      try
        while not Q.EOF do
        begin
          Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
            Q.Fields[4].AsString, MoneyStr(Q.Fields[5].AsLargeInt), Q.Fields[6].AsString]));
          Q.Next;
        end;
      finally
        DoneQuery(Q);
      end;
      O.Add(' TERMINALS (field 41 IDs the bank knows)');
      Grid(O, ['TID', 'CLASS', 'MERCHANT', 'STATUS', 'SIGNED ON', 'OFFLINE LIM', 'LAST SEEN'], Rows, [6]);
      O.Add('  TCTL <tid> CLOSE|OPEN|DECOMMISSION controls one.  TERM <tid> for detail.');
    end
    else
    begin
      Q := Query('SELECT t.terminal_id, t.terminal_class, t.status, COALESCE(t.description, ''''), COALESCE(t.branch_code, ''''), ' +
                 '  COALESCE(t.merchant_id, ''''), COALESCE(m.name, ''''), COALESCE(a.account_number, ''''), t.offline_limit, ' +
                 '  CASE WHEN t.signed_on THEN ''YES'' ELSE ''NO'' END, COALESCE(to_char(t.last_seen_at, ''YYYY-MM-DD HH24:MI:SS''), ''never'') ' +
                 '  FROM terminals t LEFT JOIN merchants m ON m.merchant_id = t.merchant_id ' +
                 '  LEFT JOIN accounts a ON a.account_id = m.settlement_account_id WHERE t.terminal_id = :p1', [Tid]);
      try
        if Q.EOF then
          raise EConsole.Create('NO TERMINAL ' + Tid);
        O.Add(' TERMINAL ' + Tid + '  ' + Q.Fields[3].AsString);
        Line(O, 'Class', Q.Fields[1].AsString + '   branch ' + Q.Fields[4].AsString);
        Line(O, 'Status', Q.Fields[2].AsString + '   signed on ' + Q.Fields[9].AsString);
        if Q.Fields[5].AsString <> '' then
        begin
          Line(O, 'Merchant', Q.Fields[5].AsString + '  ' + Q.Fields[6].AsString);
          Line(O, 'Settles to', Q.Fields[7].AsString);
          Line(O, 'Offline limit', MoneyStr(Q.Fields[8].AsLargeInt));
        end;
        Line(O, 'Last seen', Q.Fields[10].AsString);
      finally
        DoneQuery(Q);
      end;
      Heading(O, 'LAST 10 TRANSACTIONS');
      Q := Query('SELECT transaction_id, to_char(received_at, ''MM-DD HH24:MI''), tx_type, amount, status, response_code, ' +
                 '  CASE WHEN offline THEN ''OFFLINE'' ELSE '''' END FROM transactions WHERE terminal_id = :p1 ' +
                 ' ORDER BY transaction_id DESC LIMIT 10', [Tid]);
      try
        while not Q.EOF do
        begin
          Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, MoneyStr(Q.Fields[3].AsLargeInt),
            Q.Fields[4].AsString, Q.Fields[5].AsString, Q.Fields[6].AsString]));
          Q.Next;
        end;
      finally
        DoneQuery(Q);
      end;
      Grid(O, ['TX', 'TIME', 'TYPE', 'AMOUNT', 'STATUS', 'RC', ''], Rows, [1, 4]);
    end;
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'TERMINAL INQUIRY';
end;

procedure TxDetail(Id: Int64; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
  Trace: string;
begin
  Q := Query('SELECT transaction_id, idempotency_key, mti, processing_code, tx_type, status, response_code, ' +
             '  COALESCE(auth_code, ''''), amount, CASE WHEN offline THEN ''YES'' ELSE ''NO'' END, COALESCE(terminal_id, ''''), ' +
             '  COALESCE(stan, ''''), COALESCE(rrn, ''''), to_char(business_date, ''YYYY-MM-DD''), COALESCE(narrative, ''''), ' +
             '  to_char(received_at, ''YYYY-MM-DD HH24:MI:SS''), COALESCE(original_transaction_id, 0), ' +
             '  COALESCE(reversed_by_id, 0), COALESCE(operator_id, '''') FROM transactions WHERE transaction_id = :p1', [Id]);
  try
    if Q.EOF then
      raise EConsole.Create('NO TRANSACTION ' + IntToStr(Id));
    O.Add(Format(' TRANSACTION %s  %s  %s', [Q.Fields[0].AsString, Q.Fields[4].AsString, Q.Fields[5].AsString]));
    Line(O, 'Message', Q.Fields[2].AsString + ' / ' + Q.Fields[3].AsString + '   response ' + Q.Fields[6].AsString + ' ' +
      ResponseText(Q.Fields[6].AsString));
    Line(O, 'Amount', MoneyStr(Q.Fields[8].AsLargeInt) + ' BAM   offline ' + Q.Fields[9].AsString);
    Line(O, 'Terminal', Q.Fields[10].AsString + '   STAN ' + Q.Fields[11].AsString + '   RRN ' + Q.Fields[12].AsString);
    Line(O, 'Idempotency key', Q.Fields[1].AsString);
    Line(O, 'Auth code', Q.Fields[7].AsString);
    Line(O, 'Received', Q.Fields[15].AsString + '   business date ' + Q.Fields[13].AsString);
    Line(O, 'Narrative', Q.Fields[14].AsString);
    if Q.Fields[18].AsString <> '' then
      Line(O, 'Operator', Q.Fields[18].AsString);
    if Q.Fields[16].AsLargeInt <> 0 then
      Line(O, 'Reverses', 'transaction ' + Q.Fields[16].AsString);
    if Q.Fields[17].AsLargeInt <> 0 then
      Line(O, 'Reversed by', 'transaction ' + Q.Fields[17].AsString);
  finally
    DoneQuery(Q);
  end;
  Rows := TStringList.Create;
  try
    Heading(O, 'LEDGER LEGS (+ credit / - debit; they sum to zero)');
    Q := Query('SELECT a.account_number, a.title, e.amount, e.balance_after FROM ledger_entries e ' +
               '  JOIN accounts a ON a.account_id = e.account_id WHERE e.transaction_id = :p1 ORDER BY e.entry_id', [Id]);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Copy(Q.Fields[1].AsString, 1, 28), SignedMoney(Q.Fields[2].AsLargeInt),
          MoneyStr(Q.Fields[3].AsLargeInt)]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    Grid(O, ['ACCOUNT', 'TITLE', 'AMOUNT', 'BALANCE AFTER'], Rows, [3, 4]);
  finally
    Rows.Free;
  end;
  Trace := ScalarS('SELECT processing_trace FROM message_log WHERE direction = ''OUT'' AND transaction_id = :p1 ' +
                   ' ORDER BY message_id DESC LIMIT 1', [Id]);
  if Trace <> '' then
  begin
    PendingTrace := Trace;
    ShowTrace(O);
  end;
end;

procedure CmdTxn(A: TStringList; O: TStrings);
var
  S: string;
  Q: TSQLQuery;
  Rows: TStringList;
begin
  S := Arg(A, 'ID');
  if (Length(S) <= 10) and IsDigits(S) then
    TxDetail(StrToInt64(S), O)
  else
  begin
    Rows := TStringList.Create;
    try
      Q := Query('SELECT transaction_id, COALESCE(terminal_id, ''''), mti, tx_type, amount, status, response_code ' +
                 '  FROM transactions WHERE rrn = :p1 ORDER BY transaction_id', [S]);
      try
        while not Q.EOF do
        begin
          Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
            MoneyStr(Q.Fields[4].AsLargeInt), Q.Fields[5].AsString, Q.Fields[6].AsString]));
          Q.Next;
        end;
      finally
        DoneQuery(Q);
      end;
      if Rows.Count = 1 then
        TxDetail(StrToInt64(Rows[0].Split([#9])[0]), O)
      else
      begin
        O.Add(' TRANSACTIONS WITH RRN ' + S);
        Grid(O, ['TX', 'TERMINAL', 'MTI', 'TYPE', 'AMOUNT', 'STATUS', 'RC'], Rows, [1, 5]);
      end;
    finally
      Rows.Free;
    end;
  end;
  LastOk := True;
  LastStatus := 'TRANSACTION INQUIRY';
end;

procedure CmdTxns(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT transaction_id, to_char(received_at, ''MM-DD HH24:MI:SS''), COALESCE(terminal_id, ''''), tx_type, ' +
               '  amount, status, response_code, COALESCE(operator_id, '''') FROM transactions ' +
               ' ORDER BY transaction_id DESC LIMIT :p1', [IntArg(A, 'COUNT', 20)]);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
          MoneyStr(Q.Fields[4].AsLargeInt), Q.Fields[5].AsString, Q.Fields[6].AsString, Q.Fields[7].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    O.Add(' RECENT TRANSACTIONS (newest first)   TXN <id> for legs and the CBS trace');
    Grid(O, ['TX', 'RECEIVED', 'TERMINAL', 'TYPE', 'AMOUNT', 'STATUS', 'RC', 'OPR'], Rows, [1, 5]);
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'TRANSACTION LIST';
end;

procedure CmdMessages(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT message_id, to_char(logged_at, ''HH24:MI:SS.MS''), direction, COALESCE(mti, ''''), ' +
               '  COALESCE(processing_code, ''''), COALESCE(terminal_id, ''''), COALESCE(stan, ''''), COALESCE(response_code, ''''), ' +
               '  CASE WHEN elapsed_us IS NULL THEN '''' ELSE round(elapsed_us / 1000.0, 1)::text END ' +
               '  FROM message_log ORDER BY message_id DESC LIMIT :p1', [IntArg(A, 'COUNT', 20)]);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
          Q.Fields[4].AsString, Q.Fields[5].AsString, Q.Fields[6].AsString, Q.Fields[7].AsString, Q.Fields[8].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    O.Add(' MESSAGE LOG: every ISO 8583 message in and out of the CBS (newest first)');
    Grid(O, ['#', 'TIME', 'DIR', 'MTI', 'PROC', 'TERMINAL', 'STAN', 'RC', 'MS'], Rows, [1, 9]);
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'MESSAGE LOG';
end;

procedure CmdAudit(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT to_char(logged_at, ''MM-DD HH24:MI:SS''), ' +
               '  COALESCE(operator_id, CASE WHEN terminal_id = ''BACKOFF1'' THEN ''(WEB)'' ELSE ''-'' END), ' +
               '  COALESCE(terminal_id, ''''), action, COALESCE(response_code, ''''), COALESCE(detail, '''') ' +
               '  FROM audit_log ORDER BY audit_id DESC LIMIT :p1', [IntArg(A, 'COUNT', 20)]);
    O.Add(' AUDIT LOG: who did what (append-only, newest first)');
    O.Add('');
    try
      while not Q.EOF do
      begin
        O.Add(Format('  %s  %-8s %-8s %-22s RC %s', [Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString,
          Q.Fields[3].AsString, Q.Fields[4].AsString]));
        O.Add('      ' + Copy(Q.Fields[5].AsString, 1, 72));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'AUDIT LOG';
end;

procedure CmdOperators(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
begin
  Rows := TStringList.Create;
  try
    Q := Query('SELECT o.operator_id, o.name, o.role, o.status, o.failed_attempts, ' +
               '  COALESCE(to_char(o.last_signon_at, ''YYYY-MM-DD HH24:MI''), ''never''), ' +
               '  (SELECT count(*) FROM operator_sessions s WHERE s.operator_id = o.operator_id AND s.ended_at IS NULL ' +
               '      AND s.last_used_at > now() - interval ''60 minutes'') ' +
               '  FROM operators o ORDER BY o.operator_id', []);
    try
      while not Q.EOF do
      begin
        Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString, Q.Fields[3].AsString,
          Q.Fields[4].AsString, Q.Fields[5].AsString, Q.Fields[6].AsString]));
        Q.Next;
      end;
    finally
      DoneQuery(Q);
    end;
    O.Add(' OPERATORS');
    Grid(O, ['OPR', 'NAME', 'ROLE', 'STATUS', 'FAILED', 'LAST SIGN-ON', 'SESSIONS'], Rows, [5, 7]);
    O.Add('  AUDITOR looks, OPERATOR works, ADMIN runs the bank.  OPER ADD|ENABLE|DISABLE|ROLE|PASSWORD.');
  finally
    Rows.Free;
  end;
  LastOk := True;
  LastStatus := 'OPERATOR LIST';
end;

{ ------------------------------------------------------------------------- }
{ Actions (ISO 8583 to the CBS)                                             }
{ ------------------------------------------------------------------------- }

procedure CmdNewCustomer(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('910000', Kv(['FIRST', UpperCase(Arg(A, 'FIRST')), 'LAST', UpperCase(Arg(A, 'LAST')),
    'BRANCH', Arg(A, 'BRANCH')])), 'CREATE CUSTOMER', O);
end;

procedure CmdOpenAccount(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('920000', Kv(['CIF', Arg(A, 'CIF'), 'TITLE', UpperCase(Arg(A, 'TITLE'))])), 'OPEN ACCOUNT', O);
end;

procedure CmdIssueCard(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
  Uid: string;
  i: Integer;
begin
  Uid := '';
  for i := 1 to Length(Arg(A, 'UID')) do
    if Arg(A, 'UID')[i] in ['0'..'9', 'a'..'f', 'A'..'F'] then
      Uid := Uid + UpCase(Arg(A, 'UID')[i]);
  Req := Admin('930000', Kv(['UID', Uid, 'NAME', UpperCase(Arg(A, 'NAME'))]));
  Req.SetField(102, ResolveAccount(Arg(A, 'ACCOUNT')));
  SendAndShow(Req, 'ISSUE CARD', O);
end;

procedure CmdCardStatus(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
  Pan: string;
begin
  Pan := ResolveCardPan(Arg(A, 'CARD'));
  Req := Admin('940000', Kv(['STATUS', UpperCase(Arg(A, 'STATUS')), 'REASON', Arg(A, 'REASON')]));
  Req.SetField(2, Pan);
  SendAndShow(Req, 'CARD STATUS', O);
end;

procedure CmdRegisterTerminal(A: TStringList; O: TStrings);
var
  Settle, Limit: string;
begin
  Settle := Arg(A, 'SETTLEMENT');
  if Settle <> '' then
    Settle := ResolveAccount(Settle);
  Limit := Arg(A, 'OFFLINE_LIMIT');
  if Limit <> '' then
    Limit := IntToStr(ToMinor(Limit));
  SendAndShow(Admin('950000', Kv(['TID', UpperCase(Arg(A, 'TID')), 'CLASS', 'POS',
    'MERCHANT', UpperCase(Arg(A, 'MERCHANT')), 'MERCHANT_NAME', UpperCase(Arg(A, 'MERCHANT_NAME')),
    'SETTLEMENT', Settle, 'OFFLINE_LIMIT', Limit, 'DESC', Arg(A, 'DESC')])), 'REGISTER TERMINAL', O);
end;

function Financial(const ProcCode: string; Amount: Int64): TIsoMessage;
begin
  Result := NewRequest('0200', ProcCode);
  if Amount > 0 then
    Result.SetField(4, IntToStr(Amount));
  Result.SetField(49, '977');
end;

procedure CmdDeposit(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
begin
  Req := Financial('210000', ToMinor(Arg(A, 'AMOUNT')));
  Req.SetField(103, ResolveAccount(Arg(A, 'ACCOUNT')));
  if Arg(A, 'MEMO') <> '' then
    Req.SetField(48, Kv(['MEMO', Copy(Arg(A, 'MEMO'), 1, 100)]));
  SendAndShow(Req, 'CASH DEPOSIT', O);
end;

procedure CmdWithdraw(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
begin
  Req := Financial('010000', ToMinor(Arg(A, 'AMOUNT')));
  Req.SetField(102, ResolveAccount(Arg(A, 'ACCOUNT')));
  if Arg(A, 'MEMO') <> '' then
    Req.SetField(48, Kv(['MEMO', Copy(Arg(A, 'MEMO'), 1, 100)]));
  SendAndShow(Req, 'CASH WITHDRAWAL', O);
end;

procedure CmdTransfer(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
begin
  Req := Financial('400000', ToMinor(Arg(A, 'AMOUNT')));
  Req.SetField(102, ResolveAccount(Arg(A, 'FROM')));
  { "@adnan": pay a payment tag, the core finds the account }
  if Copy(Trim(Arg(A, 'TO')), 1, 1) = '@' then
    Req.SetField(48, Kv(['TO_ALIAS', Trim(Arg(A, 'TO')), 'MEMO', Copy(Arg(A, 'MEMO'), 1, 100)]))
  else
  begin
    Req.SetField(103, ResolveAccount(Arg(A, 'TO')));
    if Arg(A, 'MEMO') <> '' then
      Req.SetField(48, Kv(['MEMO', Copy(Arg(A, 'MEMO'), 1, 100)]));
  end;
  SendAndShow(Req, 'TRANSFER', O);
end;

{ TAG <cif> <@tag> [account]  or  TAG <cif> RELEASE }
procedure CmdTag(A: TStringList; O: TStrings);
var
  Tag, Acct: string;
begin
  Tag := Trim(Arg(A, 'TAG'));
  if SameText(Tag, 'RELEASE') then
    SendAndShow(Admin('970000', Kv(['CIF', Arg(A, 'CIF'), 'ACTION', 'RELEASE'])), 'PAYMENT TAG', O)
  else
  begin
    Acct := Arg(A, 'ACCOUNT');
    if Acct <> '' then
      Acct := ResolveAccount(Acct);
    SendAndShow(Admin('970000', Kv(['CIF', Arg(A, 'CIF'), 'ACTION', 'SET', 'ALIAS', Tag, 'ACCOUNT', Acct])),
      'PAYMENT TAG', O);
  end;
end;

procedure CmdBalance(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
begin
  Req := Financial('310000', 0);
  Req.SetField(102, ResolveAccount(Arg(A, 'ACCOUNT')));
  SendAndShow(Req, 'BALANCE INQUIRY', O);
end;

{ An operator reversal: 0400 on behalf of the original terminal, pointing at
  the original through field 90, as the back-office does. }
procedure CmdReverse(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Req: TIsoMessage;
  Mti, Stan, TxTime, Rrn, Tid, Acq, Proc: string;
  Amount: Int64;
begin
  Q := Query('SELECT mti, COALESCE(stan, ''''), COALESCE(transmission_at, ''''), COALESCE(rrn, ''''), ' +
             '  COALESCE(terminal_id, ''''), COALESCE(acquirer_id, ''0''), processing_code, amount, status ' +
             '  FROM transactions WHERE transaction_id = :p1', [StrToInt64Def(Arg(A, 'ID'), 0)]);
  try
    if Q.EOF then
      raise EConsole.Create('NO TRANSACTION ' + Arg(A, 'ID'));
    Mti := Q.Fields[0].AsString;
    Stan := Q.Fields[1].AsString;
    TxTime := Q.Fields[2].AsString;
    Rrn := Q.Fields[3].AsString;
    Tid := Q.Fields[4].AsString;
    Acq := Q.Fields[5].AsString;
    Proc := Q.Fields[6].AsString;
    Amount := Q.Fields[7].AsLargeInt;
  finally
    DoneQuery(Q);
  end;
  if (Stan = '') or (TxTime = '') then
    raise EConsole.Create('THAT TRANSACTION HAS NO STAN / TRANSMISSION TIME TO REFERENCE');
  Req := NewRequest('0400', Proc);
  Req.SetField(4, IntToStr(Amount));
  Req.SetField(37, Rrn);
  Req.SetField(41, Tid);
  Req.SetField(90, Mti + Stan + TxTime + StringReplace(Format('%11s', [Acq]), ' ', '0', [rfReplaceAll]) + '00000000000');
  SendAndShow(Req, 'REVERSAL', O);
end;

procedure CmdEcho(A: TStringList; O: TStrings);
var
  Req: TIsoMessage;
begin
  Req := NewRequest('0800', '');
  Req.SetField(70, '301');
  SendAndShow(Req, 'ECHO TEST', O);
end;

procedure CmdStatus(A: TStringList; O: TStrings);
var
  R: TIsoMessage;
  F, Peers: string;
  Up: Int64;
begin
  R := Send(Admin('992000', ''), 'SYSTEM STATUS', O);
  try
    if LastOk then
    begin
      F := R.F(48);
      Up := StrToInt64Def(KvGet(F, 'UPTIME'), 0);
      O.Add('');
      O.Add(Format(' CORE BANKING SYSTEM v%s', [KvGet(F, 'VERSION')]));
      Line(O, 'Bank', KvGet(F, 'BANK') + ' ' + KvGet(F, 'BANK_NAME') + '   (' + KvGet(F, 'BANK_STATUS') + ')');
      Line(O, 'Business date', KvGet(F, 'BUSINESS_DATE'));
      if KvGet(F, 'AUTH') = 'STOPPED' then
        Line(O, 'Authorizations', '*** STOPPED: ' + KvGet(F, 'AUTH_REASON'))
      else
        Line(O, 'Authorizations', 'OPEN (payments are being approved)');
      Line(O, 'Started', Format('%s   up %dd %.2dh %.2dm', [KvGet(F, 'STARTED'), Up div 86400, (Up mod 86400) div 3600,
        (Up mod 3600) div 60]));
      Line(O, 'Requests', KvGet(F, 'REQUESTS') + ' since start');
      Line(O, 'Connections', KvGet(F, 'CONNS') + ' open   operator sessions ' + KvGet(F, 'SESSIONS'));
      Line(O, 'Log level', KvGet(F, 'LOG_LEVEL') + '   danger zone ' + KvGet(F, 'DANGER_ZONE') + '   database ' + KvGet(F, 'DB'));
      Peers := StringReplace(KvGet(F, 'PEERS'), ',', ', ', [rfReplaceAll]);
      if Peers <> '' then
        Line(O, 'Connected peers', Peers);
      BankStatus := KvGet(F, 'BANK_STATUS');
    end;
    ShowTrace(O);
  finally
    R.Free;
  end;
end;

procedure CmdTerminalControl(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('993000', Kv(['TID', UpperCase(Arg(A, 'TID')), 'ACTION', UpperCase(Arg(A, 'ACTION')),
    'REASON', Arg(A, 'REASON')])), 'TERMINAL CONTROL', O);
end;

procedure CmdAuthSwitch(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('994000', Kv(['MODE', UpperCase(Arg(A, 'MODE')), 'REASON', Arg(A, 'REASON')])),
    'AUTHORIZATION SWITCH', O);
end;

procedure CmdLogLevel(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('995000', Kv(['LEVEL', UpperCase(Arg(A, 'LEVEL'))])), 'LOG LEVEL', O);
end;

procedure CmdRecon(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('960000', ''), 'RECONCILIATION', O);
end;

procedure CmdParam(A: TStringList; O: TStrings);
var
  Q: TSQLQuery;
  Rows: TStringList;
  P, V: string;
begin
  P := UpperCase(Arg(A, 'PARAM'));
  if P = '' then
  begin
    Rows := TStringList.Create;
    try
      Q := Query('SELECT name, value, to_char(updated_at, ''YYYY-MM-DD HH24:MI'') FROM bank_parameters ORDER BY name', []);
      try
        while not Q.EOF do
        begin
          Rows.Add(J([Q.Fields[0].AsString, Q.Fields[1].AsString, Q.Fields[2].AsString]));
          Q.Next;
        end;
      finally
        DoneQuery(Q);
      end;
      O.Add(' BANK PARAMETERS');
      Grid(O, ['NAME', 'VALUE', 'CHANGED'], Rows, []);
      O.Add('  Changeable: CARD_TXN_LIMIT, DEFAULT_OFFLINE_LIMIT, P2P_TXN_LIMIT, P2P_DAILY_LIMIT (BAM),');
      O.Add('  CARD_VALIDITY_MONTHS.');
      O.Add('  Example: PARM CARD_TXN_LIMIT 150.00   (0 = no limit)');
    finally
      Rows.Free;
    end;
    LastOk := True;
    LastStatus := 'PARAMETERS';
    Exit;
  end;
  V := Arg(A, 'VALUE');
  if V = '' then
    raise EConsole.Create('GIVE A VALUE, E.G. PARM ' + P + ' 150.00');
  if (P = 'CARD_TXN_LIMIT') or (P = 'DEFAULT_OFFLINE_LIMIT') or (P = 'P2P_TXN_LIMIT') or (P = 'P2P_DAILY_LIMIT') then
    V := IntToStr(ToMinor(V));
  SendAndShow(Admin('998000', Kv(['PARAM', P, 'VALUE', V])), 'SET PARAMETER', O);
end;

function AskSecret(A: TStringList; const Key, Prompt: string): string;
begin
  Result := A.Values[Key];
  if (Result = '') and Assigned(SecretPrompt) then
  begin
    Result := SecretPrompt(Prompt);
    A.Values[Key] := Result;
  end;
end;

function NewPassword(A: TStringList): string;
var
  P2: string;
begin
  Result := AskSecret(A, 'PWD', '  New password (8+ characters): ');
  P2 := AskSecret(A, 'PWD2', '  Repeat the password: ');
  if Result = '' then
    raise EConsole.Create('A PASSWORD IS REQUIRED');
  if Result <> P2 then
    raise EConsole.Create('THE TWO PASSWORDS DO NOT MATCH');
end;

procedure CmdOperator(A: TStringList; O: TStrings);
var
  Action, Pwd: string;
begin
  Action := UpperCase(Arg(A, 'ACTION'));
  Pwd := '';
  if (Action = 'ADD') or (Action = 'PASSWORD') then
    Pwd := NewPassword(A);
  SendAndShow(Admin('997000', Kv(['ACTION', Action, 'OPR', UpperCase(Arg(A, 'OPR')), 'ROLE', UpperCase(Arg(A, 'ROLE')),
    'NAME', UpperCase(Arg(A, 'NAME')), 'PWD', Pwd])), 'OPERATOR MAINTENANCE', O);
end;

procedure CmdPassword(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('997000', Kv(['ACTION', 'PASSWORD', 'OPR', Session.OperatorId, 'PWD', NewPassword(A)])),
    'CHANGE PASSWORD', O);
end;

procedure CmdSetup(A: TStringList; O: TStrings);
var
  Limit, Offline: string;
begin
  RefreshBankInfo;
  if BankStatus = 'OPEN' then
    raise EConsole.Create('THE BANK IS ALREADY INSTALLED (' + BankName + '). SCRP SCRAPS IT TO START OVER.');
  if A.Values['PWD'] <> A.Values['PWD2'] then
    raise EConsole.Create('THE TWO PASSWORDS DO NOT MATCH');
  Limit := Arg(A, 'CARD_TXN_LIMIT');
  if Limit <> '' then
    Limit := IntToStr(ToMinor(Limit));
  Offline := Arg(A, 'DEFAULT_OFFLINE_LIMIT');
  if Offline <> '' then
    Offline := IntToStr(ToMinor(Offline));
  SendAndShow(Admin('900000', Kv([
    'BANK_NAME', UpperCase(Arg(A, 'BANK_NAME')), 'BANK_CODE', Arg(A, 'BANK_CODE'), 'COUNTRY', UpperCase(Arg(A, 'COUNTRY')),
    'BRANCH_CODE', Arg(A, 'BRANCH_CODE'), 'BRANCH_NAME', UpperCase(Arg(A, 'BRANCH_NAME')),
    'BUSINESS_DATE', Arg(A, 'BUSINESS_DATE'), 'CARD_BIN', Arg(A, 'CARD_BIN'),
    'CARD_VALIDITY_MONTHS', Arg(A, 'CARD_VALIDITY_MONTHS'), 'CARD_TXN_LIMIT', Limit, 'DEFAULT_OFFLINE_LIMIT', Offline,
    'OPR', UpperCase(Arg(A, 'OPR')), 'OPR_NAME', UpperCase(Arg(A, 'OPR_NAME')), 'PWD', A.Values['PWD']])), 'INSTALL BANK', O);
  if LastOk then
  begin
    RefreshBankInfo;
    O.Add('');
    O.Add(' THE BANK IS OPEN.  SIGN ON AS ' + UpperCase(Arg(A, 'OPR')) + ' (SIGN ' + UpperCase(Arg(A, 'OPR')) + ').');
  end;
end;

procedure CmdScrap(A: TStringList; O: TStrings);
begin
  SendAndShow(Admin('909000', Kv(['CONFIRM', Arg(A, 'CONFIRM')])), 'SCRAP BANK', O);
  if LastOk then
  begin
    Session.Token := '';
    Session.OperatorId := '';
    Session.Role := '';
    RefreshBankInfo;
    O.Add('');
    O.Add(' THE BANK HAS BEEN SCRAPPED.  EVERYTHING IS GONE; THE OLD JOURNAL WAS ARCHIVED.');
    O.Add(' RUN SETU TO INSTALL A NEW BANK.');
  end;
end;

{ ------------------------------------------------------------------------- }
{ Command table                                                             }
{ ------------------------------------------------------------------------- }

function Fld(const Key, Prompt: string; Required: Boolean; const Default: string = ''; Secret: Boolean = False): TFieldDef;
begin
  Result.Key := Key;
  Result.Prompt := Prompt;
  Result.Required := Required;
  Result.Default := Default;
  Result.Secret := Secret;
end;

procedure Reg(const Code, Alias, Groups, Title, Msg, Help: string; Signon: Boolean; Proc: TCmdProc;
  const Fields: array of TFieldDef);
var
  i, n: Integer;
begin
  n := Length(Commands);
  SetLength(Commands, n + 1);
  Commands[n].Code := Code;
  Commands[n].Alias := Alias;
  Commands[n].Groups := Groups;
  Commands[n].Title := Title;
  Commands[n].Msg := Msg;
  Commands[n].Help := Help;
  Commands[n].Signon := Signon;
  Commands[n].Proc := Proc;
  SetLength(Commands[n].Fields, Length(Fields));
  for i := 0 to High(Fields) do
    Commands[n].Fields[i] := Fields[i];
end;

procedure Group(const Key, Title, Desc: string);
var
  n: Integer;
begin
  n := Length(MenuGroups);
  SetLength(MenuGroups, n + 1);
  MenuGroups[n].Key := Key;
  MenuGroups[n].Title := Title;
  MenuGroups[n].Desc := Desc;
end;

procedure BuildTable;
const
  DB = 'READ-ONLY DATABASE (role pbos_backoffice)';
begin
  Group('1', 'INQUIRY', 'Bank, customers, accounts, cards, transactions, logs');
  Group('2', 'CUSTOMERS AND ACCOUNTS', 'New customer (CIF), open account');
  Group('3', 'CARDS', 'Issue a card, block / unblock / report lost');
  Group('4', 'TELLER', 'Cash in and out, transfers, balance, reversals');
  Group('5', 'TERMINALS', 'Register a POS, open / close / decommission');
  Group('6', 'SYSTEM', 'Status, payment switch, log level, reconciliation, parameters');
  Group('7', 'OPERATORS', 'Who may sign on, roles, passwords');
  Group('8', 'BANK SETUP', 'First-time installation and the danger zone');
  Group('9', 'SESSION', 'Sign on and off, help, exit');

  Reg('SIGN', 'SIGNON', '9', 'Operator sign-on', '0600/990000',
    'Signs you on; every later message carries your session and is audited under your ID. Five wrong passwords revoke the operator.',
    False, @CmdSignOn, [Fld('OPR', 'Operator ID', True), Fld('PWD', 'Password', True, '', True)]);
  Reg('SOFF', 'SIGNOFF', '9', 'Operator sign-off', '0600/991000', 'Ends your session in the core.', True, @CmdSignOff, []);
  Reg('HELP', 'HELP', '9', 'List transaction codes, or HELP <code>', 'NOTHING', 'Shows what each code does and its fields.',
    False, @CmdHelp, [Fld('CODE', 'Transaction code', False)]);
  Reg('EXIT', 'QUIT', '9', 'Sign off and leave the console', 'NOTHING', 'Signs off first if you are signed on.', False, @CmdExit, []);

  Reg('BANK', 'BANK', '1,8', 'Bank, branches, parameters and general ledger', DB,
    'The institution as installed: identity, parameters, GL balances, whether the books balance.', True, @CmdBank, []);
  Reg('CUST', 'CUSTOMER', '1,2', 'Customer inquiry (list, or one by CIF / name)', DB,
    'No argument lists everyone; a CIF or a unique name shows accounts and cards.', True, @CmdCustomer,
    [Fld('QUERY', 'CIF or part of the name', False)]);
  Reg('ACCT', 'ACCOUNT', '1,4', 'Account inquiry: balance and last entries', DB,
    'Give the full account number or its last digits.', True, @CmdAccount, [Fld('ACCOUNT', 'Account number or last digits', True)]);
  Reg('STMT', 'STATEMENT', '1,4', 'Account statement with running balance', DB,
    'Oldest first, with opening and closing balance.', True, @CmdStatement,
    [Fld('ACCOUNT', 'Account number or last digits', True), Fld('COUNT', 'Number of entries', False, '30')]);
  Reg('CARD', 'CARD', '1,3', 'Card inquiry by PAN, RFID UID or last 4 digits', DB,
    'Shows status, expiry, account and the card''s last transactions.', True, @CmdCard, [Fld('CARD', 'PAN, UID or last 4', True)]);
  Reg('TERM', 'TERMINAL', '1,5', 'Terminal list, or one terminal in detail', DB,
    'Every field-41 ID the bank knows, their status and when they were last seen.', True, @CmdTerminal,
    [Fld('TID', 'Terminal ID', False)]);
  Reg('TXN', 'TXN', '1,4', 'Transaction inquiry: legs and the CBS trace', DB,
    'By transaction number or by RRN (field 37).', True, @CmdTxn, [Fld('ID', 'Transaction number or RRN', True)]);
  Reg('TXNS', 'TXNS', '1', 'Recent transactions', DB, 'Approved and declined, newest first.', True, @CmdTxns,
    [Fld('COUNT', 'How many', False, '20')]);
  Reg('MSGS', 'MESSAGES', '1,6', 'Message log: every ISO 8583 message', DB,
    'What came in and what went out of the CBS, with response codes and time spent.', True, @CmdMessages,
    [Fld('COUNT', 'How many', False, '20')]);
  Reg('AUDT', 'AUDIT', '1,7', 'Audit log: who did what', DB,
    'Every administrative message and everything done under an operator session.', True, @CmdAudit,
    [Fld('COUNT', 'How many', False, '20')]);

  Reg('CUSN', 'NEWCUSTOMER', '2', 'Create customer (CIF)', '0600/910000',
    'Creates the customer record that accounts and cards hang off.', True, @CmdNewCustomer,
    [Fld('FIRST', 'First name', True), Fld('LAST', 'Last name', True), Fld('BRANCH', 'Branch code', False)]);
  Reg('ACOP', 'OPENACCOUNT', '2', 'Open a current account', '0600/920000',
    'Generates an IBAN-shaped number with MOD 97-10 check digits.', True, @CmdOpenAccount,
    [Fld('CIF', 'Customer CIF', True), Fld('TITLE', 'Account title', False)]);

  Reg('PTAG', 'TAG', '2', 'Set or release a customer''s payment tag (@name)', '0600/970000',
    'Friends pay each other by tag in the app. RELEASE frees it; nobody else can take it for 90 days.', True, @CmdTag,
    [Fld('CIF', 'Customer CIF', True), Fld('TAG', '@tag, or RELEASE', True), Fld('ACCOUNT', 'Pays into (default: first account)', False)]);

  Reg('CDIS', 'ISSUECARD', '3', 'Issue a card on an account', '0600/930000',
    'PAN = BIN + sequence + Luhn digit; links the RFID/NFC tag UID to it.', True, @CmdIssueCard,
    [Fld('ACCOUNT', 'Account (or last digits)', True), Fld('UID', 'RFID/NFC UID (hex)', False),
     Fld('NAME', 'Name on card', False)]);
  Reg('CDST', 'CARDSTATUS', '3', 'Change card status', '0600/940000',
    'BLOCKED can be lifted (ACTIVE). LOST, STOLEN and CLOSED are final.', True, @CmdCardStatus,
    [Fld('CARD', 'Card (PAN, UID or last 4)', True), Fld('STATUS', 'ACTIVE|BLOCKED|LOST|STOLEN|CLOSED', True),
     Fld('REASON', 'Reason', False)]);

  Reg('CDEP', 'DEPOSIT', '4', 'Cash deposit', '0200/210000',
    'Debit GL cash in vault, credit the customer. The reason is shown in the customer''s app.', True, @CmdDeposit,
    [Fld('ACCOUNT', 'Account (or last digits)', True), Fld('AMOUNT', 'Amount in BAM', True), Fld('MEMO', 'Reason (customer sees it)', False)]);
  Reg('CWDL', 'WITHDRAW', '4', 'Cash withdrawal', '0200/010000',
    'Debit the customer (funds checked), credit the vault. The reason is shown in the customer''s app.', True, @CmdWithdraw,
    [Fld('ACCOUNT', 'Account (or last digits)', True), Fld('AMOUNT', 'Amount in BAM', True), Fld('MEMO', 'Reason (customer sees it)', False)]);
  Reg('XFER', 'TRANSFER', '4', 'Transfer between accounts, or to a payment tag', '0200/400000',
    'Field 102 to field 103, or to @tag (48 TO_ALIAS=). GL accounts allowed from the console (a staff privilege).',
    True, @CmdTransfer,
    [Fld('FROM', 'From account', True), Fld('TO', 'To account or @tag', True), Fld('AMOUNT', 'Amount in BAM', True),
     Fld('MEMO', 'Memo', False)]);
  Reg('BALQ', 'BALANCE', '4', 'Balance inquiry through the core', '0200/310000',
    'Asks the CBS (not the database) for the balance; recorded like any financial request.', True, @CmdBalance,
    [Fld('ACCOUNT', 'Account (or last digits)', True)]);
  Reg('REVT', 'REVERSE', '4', 'Reverse a transaction', '0400',
    'Posts the mirror image of the original; the original stays in the ledger, marked REVERSED.', True, @CmdReverse,
    [Fld('ID', 'Transaction number', True)]);

  Reg('TRMR', 'NEWTERMINAL', '5', 'Register a POS terminal', '0600/950000',
    'A new merchant ID also creates the merchant (needs a name and settlement account).', True, @CmdRegisterTerminal,
    [Fld('TID', 'Terminal ID (field 41)', True), Fld('MERCHANT', 'Merchant ID', True),
     Fld('MERCHANT_NAME', 'Merchant name (new merchant)', False), Fld('SETTLEMENT', 'Settlement account', False),
     Fld('OFFLINE_LIMIT', 'Offline limit in BAM', False), Fld('DESC', 'Description', False)]);
  Reg('TCTL', 'TERMCTL', '5', 'Open, close or decommission a terminal', '0600/993000',
    'CLOSE stops a terminal at once (it gets 58); OPEN lets it back; DECOMMISSION is final.', True, @CmdTerminalControl,
    [Fld('TID', 'Terminal ID', True), Fld('ACTION', 'OPEN|CLOSE|DECOMMISSION', True), Fld('REASON', 'Reason', False)]);

  Reg('SYST', 'STATUS', '6', 'System status of the core', '0600/992000',
    'Version, uptime, requests, connections, sessions, payment switch, log level.', True, @CmdStatus, []);
  Reg('ECHO', 'ECHO', '6', 'Echo test (is the core alive?)', '0800/301', 'The network-management heartbeat terminals send.',
    True, @CmdEcho, []);
  Reg('AUTH', 'PAYMENTS', '6', 'Stop or resume all authorizations', '0600/994000',
    'STOP: purchases, cash and transfers answer 91 (terminals go to stand-in/offline). Reversals still work.', True,
    @CmdAuthSwitch, [Fld('MODE', 'STOP|RESUME', True), Fld('REASON', 'Reason (for STOP)', False)]);
  Reg('LOGL', 'LOGLEVEL', '6', 'Change the core''s log level', '0600/995000',
    'DEBUG adds every message''s fields and trace to the CBS log. Resets on restart.', True, @CmdLogLevel,
    [Fld('LEVEL', 'DEBUG|INFO|WARN|ERROR', True)]);
  Reg('RECN', 'RECON', '6', 'Run reconciliation', '0600/960000',
    'Cached balances vs ledger, and the whole ledger must sum to zero.', True, @CmdRecon, []);
  Reg('PARM', 'PARAM', '6,8', 'Show or change bank parameters', 'READ-ONLY DATABASE / 0600/998000',
    'No arguments shows them all; PARM <name> <value> changes one.', True, @CmdParam,
    [Fld('PARAM', 'Parameter name', False), Fld('VALUE', 'New value', False)]);

  Reg('OPRS', 'OPERATORS', '7', 'List operators and their sessions', DB, 'Roles, status, failed sign-ons.', True,
    @CmdOperators, []);
  Reg('OPER', 'OPERATOR', '7', 'Add, enable, disable an operator, change role', '0600/997000',
    'ADMIN only. ADD asks for a password. A revoked operator is let back in with ENABLE.', True, @CmdOperator,
    [Fld('ACTION', 'ADD|ENABLE|DISABLE|ROLE|PASSWORD', True), Fld('OPR', 'Operator ID', True),
     Fld('ROLE', 'ADMIN|OPERATOR|AUDITOR', False), Fld('NAME', 'Full name', False),
     Fld('PWD', 'Password (ADD / PASSWORD)', False, '', True), Fld('PWD2', 'Repeat password', False, '', True)]);
  Reg('PASS', 'PASSWORD', '7', 'Change your own password', '0600/997000', 'Any role may change its own password.', True,
    @CmdPassword, [Fld('PWD', 'New password', True, '', True), Fld('PWD2', 'Repeat password', True, '', True)]);

  Reg('SETU', 'SETUP', '8', 'Install the bank (first time only)', '0600/900000',
    'Sets the bank''s identity and parameters and creates the first ADMIN operator. Only while the bank is NEW.', True,
    @CmdSetup,
    [Fld('BANK_NAME', 'Bank name', True, 'MAREX BANKING SYSTEM'),
     Fld('BANK_CODE', 'Bank code (3 digits)', True, '777'),
     Fld('COUNTRY', 'Country (ISO 3166, 2 letters)', True, 'BA'),
     Fld('BRANCH_CODE', 'Head office branch code', True, '001'),
     Fld('BRANCH_NAME', 'Head office name', True, 'MAREX HEAD OFFICE'),
     Fld('BUSINESS_DATE', 'First business date', True, FormatDateTime('yyyy-mm-dd', Date)),
     Fld('CARD_BIN', 'Card BIN (6 digits)', True, '777001'),
     Fld('CARD_VALIDITY_MONTHS', 'Card validity (months)', True, '48'),
     Fld('CARD_TXN_LIMIT', 'Card purchase limit, BAM (0=none)', True, '200.00'),
     Fld('DEFAULT_OFFLINE_LIMIT', 'Default POS offline limit, BAM', True, '20.00'),
     Fld('OPR', 'First ADMIN operator ID', True),
     Fld('OPR_NAME', 'Operator''s full name', False),
     Fld('PWD', 'Operator password (8+)', True, '', True),
     Fld('PWD2', 'Repeat the password', True, '', True)]);
  Reg('SCRP', 'SCRAP', '8', 'DANGER ZONE: scrap the bank', '0600/909000',
    'Wipes every customer, account, card, transaction, log and operator, then puts back an empty NEW bank. ' +
    'Needs CBS_DANGER_ZONE=1 on the server and the bank''s name as confirmation.', True, @CmdScrap,
    [Fld('CONFIRM', 'Type the bank''s name to confirm', True)]);
end;

{ ------------------------------------------------------------------------- }
{ Parsing and running                                                       }
{ ------------------------------------------------------------------------- }

function FindCommand(const Name: string): Integer;
var
  i: Integer;
  U: string;
begin
  U := UpperCase(Trim(Name));
  for i := 0 to High(Commands) do
    if (Commands[i].Code = U) or (Commands[i].Alias = U) then
      Exit(i);
  Result := -1;
end;

function IsKeyName(const K: string): Boolean;
var
  i: Integer;
begin
  Result := (K <> '') and (K[1] in ['A'..'Z', 'a'..'z']);
  for i := 1 to Length(K) do
    if not (K[i] in ['A'..'Z', 'a'..'z', '0'..'9', '_']) then
      Exit(False);
end;

{ Tokens split on spaces; "quoted text" stays together; KEY=value is named. }
procedure SplitLine(const Line: string; out Cmd: string; Named, Positional: TStringList);
var
  i: Integer;
  Tok: string;
  InQuote, HaveTok: Boolean;
  Tokens: TStringList;

  procedure Flush;
  begin
    if HaveTok then
      Tokens.Add(Tok);
    Tok := '';
    HaveTok := False;
  end;

begin
  Cmd := '';
  Named.Clear;
  Positional.Clear;
  Tokens := TStringList.Create;
  try
    Tok := '';
    HaveTok := False;
    InQuote := False;
    for i := 1 to Length(Line) do
    begin
      if Line[i] = '"' then
      begin
        InQuote := not InQuote;
        HaveTok := True;
      end
      else if (Line[i] in [' ', #9]) and not InQuote then
        Flush
      else
      begin
        Tok := Tok + Line[i];
        HaveTok := True;
      end;
    end;
    Flush;
    if Tokens.Count = 0 then
      Exit;
    Cmd := Tokens[0];
    for i := 1 to Tokens.Count - 1 do
      if IsKeyName(Copy(Tokens[i], 1, Pos('=', Tokens[i]) - 1)) then
        Named.Values[UpperCase(Copy(Tokens[i], 1, Pos('=', Tokens[i]) - 1))] := Copy(Tokens[i], Pos('=', Tokens[i]) + 1, MaxInt)
      else
        Positional.Add(Tokens[i]);
  finally
    Tokens.Free;
  end;
end;

{ Positional values fill the command's fields in order (skipping named
  ones); extra words are appended to the last field, so memos and reasons
  need no quotes. }
procedure BindArgs(Idx: Integer; Named, Positional: TStringList);
var
  f, p: Integer;
  LastKey: string;
begin
  p := 0;
  LastKey := '';
  for f := 0 to High(Commands[Idx].Fields) do
  begin
    if p >= Positional.Count then
      Break;
    if Named.Values[Commands[Idx].Fields[f].Key] <> '' then
      Continue;
    Named.Values[Commands[Idx].Fields[f].Key] := Positional[p];
    LastKey := Commands[Idx].Fields[f].Key;
    Inc(p);
  end;
  while (p < Positional.Count) and (LastKey <> '') do
  begin
    Named.Values[LastKey] := Named.Values[LastKey] + ' ' + Positional[p];
    Inc(p);
  end;
end;

function FirstMissing(Idx: Integer; A: TStringList): Integer;
var
  f: Integer;
begin
  for f := 0 to High(Commands[Idx].Fields) do
    if Commands[Idx].Fields[f].Required and (A.Values[Commands[Idx].Fields[f].Key] = '') then
      Exit(f);
  Result := -1;
end;

function AllowedUnsigned(const Code: string): Boolean;
begin
  if (Code = 'SIGN') or (Code = 'HELP') or (Code = 'EXIT') then
    Exit(True);
  { a bank that is not installed has no operators yet }
  Result := (BankStatus <> 'OPEN') and ((Code = 'SETU') or (Code = 'SYST') or (Code = 'SCRP') or (Code = 'BANK'));
end;

procedure RunCommand(Idx: Integer; A: TStringList; O: TStrings);
var
  f: Integer;
begin
  LastOk := False;
  LastStatus := '';
  PendingTrace := '';
  try
    if Commands[Idx].Signon and (Session.Token = '') then
    begin
      RefreshBankInfo;
      if not AllowedUnsigned(Commands[Idx].Code) then
        if BankStatus <> 'OPEN' then
          raise EConsole.Create('THE BANK IS NOT INSTALLED YET: RUN SETU (SETUP) FIRST')
        else
          raise EConsole.Create('SIGN ON FIRST:  SIGN <operator id>');
    end;
    for f := 0 to High(Commands[Idx].Fields) do
      with Commands[Idx].Fields[f] do
        if (A.Values[Key] = '') and (Default <> '') then
          A.Values[Key] := Default;
    f := FirstMissing(Idx, A);
    if f >= 0 then
      raise EConsole.Create(Commands[Idx].Fields[f].Prompt + ' IS REQUIRED  (HELP ' + Commands[Idx].Code + ')');
    Commands[Idx].Proc(A, O);
  except
    on E: Exception do
    begin
      LastOk := False;
      LastStatus := UpperCase(E.Message);
      O.Add(' *** ' + LastStatus);
    end;
  end;
end;

initialization
  BuildTable;

end.
