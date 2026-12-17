program marex;

{ MAREX operator console.

    marex                      line mode: a prompt, transaction codes, answers
    marex --screen | -s        full-screen 3270-style mode (menus, forms, F-keys)
    marex <code> [fields...]   one command and exit (scripts, cron);
                               exit status 0 = approved / done, 1 = not
    marex setup --file <path>  install the bank from a KEY=VALUE file ('-' = stdin)
    marex < commands.txt       batch: one command per line

  Sign-on: in line and screen mode you are asked; for one-shot and batch use
  MAREX_OPERATOR and MAREX_PASSWORD (or you are asked, on a terminal).

  The console talks to the CBS over ISO 8583 (MAREX_CBS_HOST / MAREX_CBS_PORT,
  default 127.0.0.1:7000, as terminal MAREX_TERMINAL = CONSOLE1) and reads
  the database through the read-only role (MAREX_DB_*). See docs/console.md. }

{$mode objfpc}{$H+}

uses
  {$IFDEF UNIX}cthreads,{$ENDIF}
  Classes, SysUtils, postgres3dyn, IsoSpec, ConTerm, ConLink, ConCmds, ConScreen;

procedure PrintLines(O: TStrings);
var
  i: Integer;
begin
  for i := 0 to O.Count - 1 do
    WriteLn(O[i]);
end;

function LineSecret(const Prompt: string): string;
begin
  Result := ReadSecret(Prompt);
end;

procedure Banner;
begin
  WriteLn(' ===========================================================================');
  WriteLn('  M A R E X   B A N K I N G   S Y S T E M              OPERATOR CONSOLE');
  if BankStatus = '' then
    WriteLn('  DATABASE NOT REACHABLE: inquiries will fail until it is back')
  else
    WriteLn(Format('  BANK %s   STATUS %s   BUSINESS DATE %s', [BankName, BankStatus, BusinessDate]));
  WriteLn(Format('  TERMINAL %s   HELP lists transaction codes,  EXIT leaves', [TerminalId]));
  WriteLn(' ===========================================================================');
  if (BankStatus <> '') and (BankStatus <> 'OPEN') then
  begin
    WriteLn;
    WriteLn('  THIS BANK IS NOT INSTALLED YET.  TYPE  SETU  TO INSTALL IT.');
  end;
end;

{ Asks for whatever required field is still empty. False = input ended. }
function PromptMissing(Idx: Integer; A: TStringList): Boolean;
var
  f, Tries: Integer;
  V, P: string;
begin
  Result := True;
  for f := 0 to High(Commands[Idx].Fields) do
    with Commands[Idx].Fields[f] do
    begin
      if (A.Values[Key] <> '') or not Required then
        Continue;
      Tries := 0;
      repeat
        P := '  ' + Prompt;
        if Default <> '' then
          P := P + ' [' + Default + ']';
        P := P + ': ';
        if Secret then
          V := ReadSecret(P)
        else
        begin
          Write(P);
          Flush(Output);
          if EOF(Input) then
            Exit(False);
          ReadLn(V);
        end;
        V := Trim(V);
        if (V = '') and (Default <> '') then
          V := Default;
        Inc(Tries);
      until (V <> '') or (Tries >= 3);
      if V = '' then
        Exit(False);
      A.Values[Key] := V;
    end;
end;

procedure ExecLine(const L: string; Interactive: Boolean);
var
  Cmd: string;
  Named, Pos_: TStringList;
  O: TStringList;
  Idx: Integer;
begin
  Named := TStringList.Create;
  Pos_ := TStringList.Create;
  O := TStringList.Create;
  try
    SplitLine(L, Cmd, Named, Pos_);
    if Cmd = '' then
      Exit;
    if (UpperCase(Cmd) = 'SCRN') or (UpperCase(Cmd) = 'SCREEN') then
    begin
      RunScreen;
      Exit;
    end;
    Idx := FindCommand(Cmd);
    if Idx < 0 then
    begin
      WriteLn(' *** UNKNOWN TRANSACTION CODE ', UpperCase(Cmd), ' (HELP LISTS THEM)');
      LastOk := False;
      Exit;
    end;
    BindArgs(Idx, Named, Pos_);
    if Interactive and (Commands[Idx].Code = 'SCRP') and (Named.Values['CONFIRM'] = '') then
    begin
      WriteLn;
      WriteLn('  !!! DANGER ZONE !!!  This deletes every customer, account, card, transaction,');
      WriteLn('  ledger entry, log entry and operator of ', BankName, ', and starts an empty bank.');
      WriteLn('  There is no undo.  Type the bank''s name exactly to go ahead, or press ENTER to stop.');
    end;
    if Interactive and (FirstMissing(Idx, Named) >= 0) then
      if not PromptMissing(Idx, Named) then
      begin
        WriteLn(' *** CANCELLED');
        LastOk := False;
        Exit;
      end;
    RunCommand(Idx, Named, O);
    PrintLines(O);
    if LastStatus <> '' then
    begin
      WriteLn;
      if LastOk then
        WriteLn(' ', LastStatus)
      else if (O.Count = 0) or (Pos(LastStatus, O[O.Count - 1]) = 0) then
        WriteLn(' *** ', LastStatus);
    end;
  finally
    Named.Free;
    Pos_.Free;
    O.Free;
  end;
end;

{ Signs on from MAREX_OPERATOR / MAREX_PASSWORD, or by asking. }
procedure SignOnPrompt(Ask: Boolean);
var
  Opr, Pwd: string;
  A, O: TStringList;
begin
  Opr := GetEnvironmentVariable('MAREX_OPERATOR');
  Pwd := GetEnvironmentVariable('MAREX_PASSWORD');
  if (Opr = '') and Ask and StdinIsTerminal then
  begin
    Write('  Operator ID (ENTER to skip): ');
    Flush(Output);
    if EOF(Input) then
      Exit;
    ReadLn(Opr);
  end;
  Opr := Trim(Opr);
  if Opr = '' then
    Exit;
  if Pwd = '' then
  begin
    if not StdinIsTerminal then
      Exit;
    Pwd := ReadSecret('  Password: ');
  end;
  A := TStringList.Create;
  O := TStringList.Create;
  try
    A.Values['OPR'] := Opr;
    A.Values['PWD'] := Pwd;
    RunCommand(FindCommand('SIGN'), A, O);
    PrintLines(O);
    if not LastOk then
      WriteLn(' *** ', LastStatus);
  finally
    A.Free;
    O.Free;
  end;
end;

procedure LineMode;
var
  L, Prompt: string;
  Tty: Boolean;
begin
  Tty := StdinIsTerminal;
  if Tty then
    Banner;
  if BankStatus = 'OPEN' then
  begin
    if Tty then
      WriteLn;
    SignOnPrompt(Tty);
  end;
  while not QuitRequested do
  begin
    if Session.OperatorId <> '' then
      Prompt := Session.OperatorId + ' ===> '
    else
      Prompt := 'MAREX ===> ';
    if Tty then
    begin
      WriteLn;
      Write(Prompt);
      Flush(Output);
    end;
    if EOF(Input) then
      Break;
    ReadLn(L);
    if not Tty and (Trim(L) <> '') then
      WriteLn(Prompt, L);
    if (Trim(L) = '') or (Trim(L)[1] = '#') then
      Continue;
    ExecLine(L, Tty);
  end;
  SignOffQuietly;
  if Tty then
    WriteLn(' SIGNED OFF.  GOODBYE.');
end;

procedure SetupFromFile(const Path: string);
var
  F: TStringList;
  A, O: TStringList;
  i, Idx: Integer;
  S, V: string;
begin
  F := TStringList.Create;
  A := TStringList.Create;
  O := TStringList.Create;
  try
    if Path = '-' then
    begin
      while not EOF(Input) do
      begin
        ReadLn(S);
        F.Add(S);
      end;
    end
    else
      F.LoadFromFile(Path);
    for i := 0 to F.Count - 1 do
    begin
      S := Trim(F[i]);
      if (S = '') or (S[1] = '#') or (Pos('=', S) = 0) then
        Continue;
      V := Trim(Copy(S, Pos('=', S) + 1, MaxInt));
      if Pos(' #', V) > 0 then
        V := Trim(Copy(V, 1, Pos(' #', V) - 1));   { inline comment }
      A.Values[UpperCase(Trim(Copy(S, 1, Pos('=', S) - 1)))] := V;
    end;
    if (A.Values['PWD'] = '') and StdinIsTerminal and (Path <> '-') then
      A.Values['PWD'] := ReadSecret('  Password for the first ADMIN operator: ');
    if A.Values['PWD2'] = '' then
      A.Values['PWD2'] := A.Values['PWD'];
    Idx := FindCommand('SETU');
    RunCommand(Idx, A, O);
    PrintLines(O);
    WriteLn;
    if LastOk then
      WriteLn(' ', LastStatus)
    else
      WriteLn(' *** ', LastStatus);
  finally
    F.Free;
    A.Free;
    O.Free;
  end;
end;

procedure Usage;
begin
  WriteLn('MAREX operator console');
  WriteLn;
  WriteLn('  marex                      line mode');
  WriteLn('  marex --screen | -s        full-screen mode (menus, forms, function keys)');
  WriteLn('  marex <code> [fields...]   run one command, e.g.  marex ACCT 0192   marex SYST');
  WriteLn('  marex setup --file <path>  install the bank from a KEY=VALUE file (- = stdin)');
  WriteLn('  marex < commands.txt       run commands from a file, one per line');
  WriteLn;
  WriteLn('  MAREX_OPERATOR / MAREX_PASSWORD sign on without asking (one-shot and batch).');
  WriteLn('  Type HELP inside the console for every transaction code.  Docs: docs/console.md');
end;

var
  i, Idx: Integer;
  L: string;
begin
  if (ParamCount >= 1) and ((ParamStr(1) = '-h') or (ParamStr(1) = '--help')) then
  begin
    Usage;
    Halt(0);
  end;
  try
    LoadIsoSpec(GetEnvironmentVariable('CBS_SPEC_PATH'));
  except
    try
      LoadIsoSpec('../spec/iso8583/fields.json');
    except
      on E: Exception do
      begin
        WriteLn('cannot load the ISO 8583 field spec (set CBS_SPEC_PATH): ', E.Message);
        Halt(2);
      end;
    end;
  end;
  if GetEnvironmentVariable('CBS_LIBPQ_PATH') <> '' then
    try
      InitialisePostgres3(GetEnvironmentVariable('CBS_LIBPQ_PATH'));
    except
    end;
  InitConsoleLink;
  SecretPrompt := @LineSecret;
  RefreshBankInfo;
  try
    if ParamCount = 0 then
      LineMode
    else if (ParamStr(1) = '-s') or (ParamStr(1) = '--screen') then
      RunScreen
    else if (LowerCase(ParamStr(1)) = 'setup') and (ParamCount >= 3) and (ParamStr(2) = '--file') then
      SetupFromFile(ParamStr(3))
    else
    begin
      { one-shot: the arguments are the command line }
      L := '';
      for i := 1 to ParamCount do
        if Pos(' ', ParamStr(i)) > 0 then
          L := L + ' "' + ParamStr(i) + '"'
        else
          L := L + ' ' + ParamStr(i);
      Idx := FindCommand(ParamStr(1));
      if (Idx >= 0) and Commands[Idx].Signon and (BankStatus = 'OPEN') then
        SignOnPrompt(StdinIsTerminal);
      ExecLine(Trim(L), StdinIsTerminal);
      SignOffQuietly;
      if not LastOk then
        ExitCode := 1;
    end;
  finally
    LeaveRawMode;
    CloseConsoleLink;
  end;
end.
