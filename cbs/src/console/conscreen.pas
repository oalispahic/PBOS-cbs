unit ConScreen;

{ Full-screen mode, after the IBM 3270 terminals bank operators used for
  decades (CICS transactions, ISPF panels):

    +--------------------------------------------------------------------+
    | MAREX BANKING SYSTEM        OPERATOR CONSOLE              CONSOLE1 |  title bar
    | ACCT  ACCOUNT INQUIRY                 OPR OMAR  BD 2026-12-17 14:05|
    |--------------------------------------------------------------------|
    |  body: a menu, a form to fill in, or the answer                    |
    |--------------------------------------------------------------------|
    | RC 00 ACCOUNT INQUIRY                                  ROW 1 OF 40 |  message line
    | COMMAND ===> _                                                     |
    | F1=HELP F3=BACK F5=AGAIN F7=UP F8=DOWN F12=MENU  ENTER=RUN          |
    +--------------------------------------------------------------------+

  The primary option menu lists groups by number; a group lists its
  transaction codes; a code whose required fields are missing opens a form
  (TAB between fields, ENTER sends, F3 cancels). Codes can also be typed
  straight on the command line with their fields, as in line mode.
  Terminals that swallow function keys: ESC = F3, PgUp/PgDn = F7/F8, and the
  words BACK, MENU, UP, DOWN, AGAIN, EXIT on the command line. }

{$mode objfpc}{$H+}

interface

procedure RunScreen;

implementation

uses Classes, SysUtils, ConTerm, ConLink, ConCmds;

type
  TMode = (mMenu, mGroup, mOutput, mForm);

const
  ESC = #27;
  C_RESET = ESC + '[0m';
  C_GREEN = ESC + '[0;32m';
  C_BRIGHT = ESC + '[1;37m';
  C_TITLE = ESC + '[1;32m';
  C_BAR = ESC + '[0;30;42m';
  C_ERR = ESC + '[1;31m';
  C_OK = ESC + '[1;32m';
  C_FIELD = ESC + '[4;1;37m';
  C_FIELD_ACTIVE = ESC + '[7;1;37m';
  C_DIM = ESC + '[0;36m';
  FIELD_WIDTH = 40;

var
  Mode: TMode;
  PrevMode: TMode;
  GroupIdx: Integer;
  Body: TStringList;
  Top: Integer;
  CmdLine: string;
  CmdPos: Integer;
  Msg: string;
  MsgBad: Boolean;
  ScreenCode, ScreenTitle: string;
  { form state }
  FormCmd: Integer;
  FormValues: TStringList;
  FormField: Integer;
  FormPos: Integer;
  LastLine: string;
  Rows, Cols: Integer;

function PadTo(const S: string; W: Integer): string;
begin
  Result := Copy(S, 1, W);
  while Length(Result) < W do
    Result := Result + ' ';
end;

function At(Row, Col: Integer): string;
begin
  Result := Format(ESC + '[%d;%dH', [Row, Col]);
end;

function BodyRows: Integer;
begin
  Result := Rows - 7;
end;

{ ------------------------------------------------------------------------- }
{ Screens                                                                   }
{ ------------------------------------------------------------------------- }

procedure ShowMenu;
var
  g: Integer;
begin
  Mode := mMenu;
  ScreenCode := 'MENU';
  ScreenTitle := 'PRIMARY OPTION MENU';
  Body.Clear;
  Top := 0;
  Body.Add('');
  Body.Add('  SELECT AN OPTION BY NUMBER, OR TYPE A TRANSACTION CODE (E.G. ACCT 0192)');
  Body.Add('');
  for g := 0 to High(MenuGroups) do
    Body.Add(Format('    %s   %-24s %s', [MenuGroups[g].Key, MenuGroups[g].Title, MenuGroups[g].Desc]));
  Body.Add(Format('    %s   %-24s %s', ['X', 'EXIT', 'Sign off and leave']));
  Body.Add('');
  if Session.OperatorId <> '' then
    Body.Add(Format('  SIGNED ON AS %s (%s), ROLE %s', [Session.OperatorId, Session.Name, Session.Role]))
  else if BankStatus <> 'OPEN' then
    Body.Add('  THE BANK IS NOT INSTALLED YET:  OPTION 8, THEN SETU')
  else
    Body.Add('  NOT SIGNED ON:  TYPE  SIGN');
  Body.Add(Format('  BANK %s   STATUS %s   BUSINESS DATE %s', [BankName, BankStatus, BusinessDate]));
end;

procedure ShowGroup(G: Integer);
var
  i: Integer;
begin
  Mode := mGroup;
  GroupIdx := G;
  ScreenCode := 'MENU ' + MenuGroups[G].Key;
  ScreenTitle := MenuGroups[G].Title;
  Body.Clear;
  Top := 0;
  Body.Add('');
  Body.Add('  TYPE A CODE (FIELDS OPTIONAL: A FORM ASKS FOR WHAT IS MISSING)');
  Body.Add('');
  for i := 0 to High(Commands) do
    if Pos(',' + MenuGroups[G].Key + ',', ',' + Commands[i].Groups + ',') > 0 then
    begin
      if Copy(Commands[i].Msg, 1, 9) = 'READ-ONLY' then
        Body.Add(Format('    %-5s %-46s %s', [Commands[i].Code, Commands[i].Title, 'INQUIRY']))
      else
        Body.Add(Format('    %-5s %-46s %s', [Commands[i].Code, Commands[i].Title, Commands[i].Msg]));
    end;
  Body.Add('');
  Body.Add('  F3 = BACK TO THE MENU      HELP <code> EXPLAINS ONE');
end;

procedure OpenForm(Idx: Integer; Given: TStringList);
var
  f: Integer;
begin
  PrevMode := Mode;
  Mode := mForm;
  FormCmd := Idx;
  ScreenCode := Commands[Idx].Code;
  ScreenTitle := UpperCase(Commands[Idx].Title);
  FormValues.Clear;
  for f := 0 to High(Commands[Idx].Fields) do
    with Commands[Idx].Fields[f] do
      if Given.Values[Key] <> '' then
        FormValues.Add(Given.Values[Key])
      else
        FormValues.Add(Default);
  FormField := 0;
  for f := 0 to High(Commands[Idx].Fields) do
    if FormValues[f] = '' then
    begin
      FormField := f;
      Break;
    end;
  FormPos := Length(FormValues[FormField]);
  Msg := 'FILL IN THE FIELDS AND PRESS ENTER.  * = REQUIRED.  F3 CANCELS.';
  MsgBad := False;
end;

{ ------------------------------------------------------------------------- }
{ Drawing                                                                   }
{ ------------------------------------------------------------------------- }

procedure Render;
var
  B: string;
  i, r, Row, BodyTop, Last: Integer;
  Right, S, V, Shown: string;
  CursorRow, CursorCol: Integer;
  Wrapped: TStringList;
begin
  TerminalSize(Rows, Cols);
  B := ESC + '[?25l' + ESC + '[H';
  { title bar }
  S := ' MAREX BANKING SYSTEM';
  Right := TerminalId + ' ';
  B := B + At(1, 1) + C_BAR + PadTo(S, (Cols - 16) div 2) + PadTo('OPERATOR CONSOLE', Cols - Length(Right) - (Cols - 16) div 2) +
       Right + C_RESET;
  S := ' ' + PadTo(ScreenCode, 8) + ScreenTitle;
  if Session.OperatorId <> '' then
    Right := 'OPR ' + Session.OperatorId + '  '
  else
    Right := 'NOT SIGNED ON  ';
  Right := Right + 'BD ' + BusinessDate + '  ' + FormatDateTime('hh:nn', Now) + ' ';
  B := B + At(2, 1) + C_TITLE + PadTo(S, Cols - Length(Right)) + Right + C_RESET;
  B := B + At(3, 1) + C_GREEN + StringOfChar('-', Cols) + C_RESET;

  BodyTop := 4;
  CursorRow := Rows - 1;
  CursorCol := 15 + CmdPos;
  if Mode = mForm then
  begin
    Row := BodyTop;
    B := B + At(Row, 1) + ESC + '[K';
    Inc(Row);
    Wrapped := TStringList.Create;
    try
      Wrapped.Text := WrapText(Commands[FormCmd].Help, LineEnding, [' '], Cols - 6);
      for i := 0 to Wrapped.Count - 1 do
        if i < 3 then
        begin
          B := B + At(Row, 1) + C_GREEN + PadTo('  ' + Wrapped[i], Cols - 1) + C_RESET + ESC + '[K';
          Inc(Row);
        end;
    finally
      Wrapped.Free;
    end;
    B := B + At(Row, 1) + C_DIM + PadTo('  SENDS ' + Commands[FormCmd].Msg, Cols - 1) + C_RESET + ESC + '[K';
    Inc(Row);
    B := B + At(Row, 1) + ESC + '[K';
    Inc(Row);
    for i := 0 to High(Commands[FormCmd].Fields) do
    begin
      with Commands[FormCmd].Fields[i] do
      begin
        S := '  ' + Prompt + BoolToStr(Required, ' *', '') + ' ';
        while Length(S) < 38 do
          S := S + '.';
        V := FormValues[i];
        if Secret then
          Shown := StringOfChar('*', Length(V))
        else
          Shown := V;
        if i = FormField then
          B := B + At(Row, 1) + C_GREEN + S + ' ' + C_FIELD_ACTIVE + PadTo(Shown, FIELD_WIDTH) + C_RESET + ESC + '[K'
        else
          B := B + At(Row, 1) + C_GREEN + S + ' ' + C_FIELD + PadTo(Shown, FIELD_WIDTH) + C_RESET + ESC + '[K';
        if i = FormField then
        begin
          CursorRow := Row;
          CursorCol := Length(S) + 2 + FormPos;
        end;
      end;
      Inc(Row);
    end;
    while Row <= Rows - 4 do
    begin
      B := B + At(Row, 1) + ESC + '[K';
      Inc(Row);
    end;
  end
  else
  begin
    Last := Top + BodyRows - 1;
    for r := 0 to BodyRows - 1 do
    begin
      i := Top + r;
      if i < Body.Count then
        B := B + At(BodyTop + r, 1) + C_GREEN + PadTo(Body[i], Cols - 1) + C_RESET
      else
        B := B + At(BodyTop + r, 1) + ESC + '[K';
    end;
    if Last > Body.Count - 1 then
      Last := Body.Count - 1;
  end;

  B := B + At(Rows - 3, 1) + C_GREEN + StringOfChar('-', Cols) + C_RESET;
  if (Mode <> mForm) and (Body.Count > BodyRows) then
    Right := Format('ROW %d-%d OF %d ', [Top + 1, Top + BodyRows, Body.Count])
  else
    Right := '';
  if MsgBad then
    B := B + At(Rows - 2, 1) + C_ERR + PadTo(' ' + Msg, Cols - Length(Right) - 1) + C_GREEN + Right + C_RESET
  else
    B := B + At(Rows - 2, 1) + C_OK + PadTo(' ' + Msg, Cols - Length(Right) - 1) + C_GREEN + Right + C_RESET;
  B := B + At(Rows - 1, 1) + C_GREEN + ' COMMAND ===> ' + C_BRIGHT + PadTo(CmdLine, Cols - 16) + C_RESET;
  if Mode = mForm then
    S := ' ENTER=SEND  TAB/ARROWS=NEXT FIELD  F3/ESC=CANCEL  F1=HELP'
  else
    S := ' F1=HELP  F3=BACK  F5=AGAIN  F7/PGUP=UP  F8/PGDN=DOWN  F12=MENU  ENTER=RUN';
  B := B + At(Rows, 1) + C_DIM + PadTo(S, Cols - 1) + C_RESET;
  B := B + At(CursorRow, CursorCol) + ESC + '[?25h';
  Write(B);
  Flush(Output);
end;

{ ------------------------------------------------------------------------- }
{ Running commands                                                          }
{ ------------------------------------------------------------------------- }

procedure ShowOutput(Idx: Integer; A: TStringList);
var
  O: TStringList;
begin
  Msg := 'PROCESSING ' + Commands[Idx].Code + ' ...';
  MsgBad := False;
  Render;
  O := TStringList.Create;
  try
    RunCommand(Idx, A, O);
    if QuitRequested then
      Exit;
    if Mode <> mOutput then
      PrevMode := Mode;
    if PrevMode = mForm then
      PrevMode := mMenu;
    Mode := mOutput;
    ScreenCode := Commands[Idx].Code;
    ScreenTitle := UpperCase(Commands[Idx].Title);
    Body.Assign(O);
    Body.Insert(0, '');
    Top := 0;
    Msg := LastStatus;
    MsgBad := not LastOk;
    { a fresh sign-on lands on the menu, the way CICS does after CESN }
    if (Commands[Idx].Code = 'SIGN') and LastOk then
    begin
      ShowMenu;
      Msg := LastStatus;
    end;
  finally
    O.Free;
  end;
end;

procedure SubmitForm;
var
  A: TStringList;
  f: Integer;
begin
  A := TStringList.Create;
  try
    for f := 0 to High(Commands[FormCmd].Fields) do
      A.Values[Commands[FormCmd].Fields[f].Key] := Trim(FormValues[f]);
    f := FirstMissing(FormCmd, A);
    if f >= 0 then
    begin
      FormField := f;
      FormPos := 0;
      Msg := UpperCase(Commands[FormCmd].Fields[f].Prompt) + ' IS REQUIRED';
      MsgBad := True;
      Exit;
    end;
    Mode := PrevMode;
    ShowOutput(FormCmd, A);
  finally
    A.Free;
  end;
end;

procedure RunLine(const Line: string);
var
  Cmd, U: string;
  Named, Pos_: TStringList;
  Idx, G: Integer;
begin
  U := UpperCase(Trim(Line));
  if U = '' then
    Exit;
  LastLine := Line;
  if (U = 'X') or (U = '=X') or (U = 'EXIT') or (U = 'QUIT') then
  begin
    QuitRequested := True;
    Exit;
  end;
  if (U = 'MENU') or (U = '=') then
  begin
    ShowMenu;
    Msg := '';
    Exit;
  end;
  if (U = 'BACK') or (U = 'END') then
  begin
    if Mode = mOutput then
    begin
      if (PrevMode = mGroup) then ShowGroup(GroupIdx) else ShowMenu;
    end
    else
      ShowMenu;
    Msg := '';
    Exit;
  end;
  if U = 'UP' then begin Top := Top - BodyRows; if Top < 0 then Top := 0; Exit; end;
  if U = 'DOWN' then begin if Top + BodyRows < Body.Count then Top := Top + BodyRows; Exit; end;
  if (Length(U) = 1) and (U[1] in ['1'..'9']) and (Mode in [mMenu, mGroup]) then
  begin
    for G := 0 to High(MenuGroups) do
      if MenuGroups[G].Key = U then
      begin
        ShowGroup(G);
        Msg := '';
        Exit;
      end;
  end;
  Named := TStringList.Create;
  Pos_ := TStringList.Create;
  try
    SplitLine(Line, Cmd, Named, Pos_);
    Idx := FindCommand(Cmd);
    if Idx < 0 then
    begin
      Msg := 'UNKNOWN TRANSACTION CODE ' + UpperCase(Cmd) + '  (F1 LISTS THEM)';
      MsgBad := True;
      Exit;
    end;
    if Commands[Idx].Code = 'EXIT' then
    begin
      QuitRequested := True;
      Exit;
    end;
    BindArgs(Idx, Named, Pos_);
    if (Length(Commands[Idx].Fields) > 0) and ((FirstMissing(Idx, Named) >= 0) or (Commands[Idx].Code = 'SETU') or
       (Commands[Idx].Code = 'SCRP')) and (Commands[Idx].Code <> 'HELP') then
      OpenForm(Idx, Named)
    else
      ShowOutput(Idx, Named);
  finally
    Named.Free;
    Pos_.Free;
  end;
end;

procedure Back;
begin
  case Mode of
    mForm:
      begin
        Mode := PrevMode;
        if Mode = mGroup then ShowGroup(GroupIdx) else if Mode = mMenu then ShowMenu;
        Msg := 'CANCELLED';
        MsgBad := False;
      end;
    mOutput:
      begin
        if PrevMode = mGroup then ShowGroup(GroupIdx) else ShowMenu;
        Msg := '';
      end;
    mGroup:
      begin
        ShowMenu;
        Msg := '';
      end;
    mMenu:
      QuitRequested := True;
  end;
end;

procedure EditString(var S: string; var P: Integer; const K: TKey; MaxLen: Integer);
begin
  case K.Kind of
    kChar:
      if Length(S) < MaxLen then
      begin
        Insert(K.Ch, S, P + 1);
        Inc(P);
      end;
    kBackspace:
      if P > 0 then
      begin
        Delete(S, P, 1);
        Dec(P);
      end;
    kDelete:
      if P < Length(S) then
        Delete(S, P + 1, 1);
    kLeft:
      if P > 0 then Dec(P);
    kRight:
      if P < Length(S) then Inc(P);
    kHome:
      P := 0;
    kEnd:
      P := Length(S);
  end;
end;

procedure FormKey(const K: TKey);
var
  S: string;
begin
  case K.Kind of
    kTab, kDown:
      begin
        FormField := (FormField + 1) mod Length(Commands[FormCmd].Fields);
        FormPos := Length(FormValues[FormField]);
      end;
    kBackTab, kUp:
      begin
        FormField := (FormField + Length(Commands[FormCmd].Fields) - 1) mod Length(Commands[FormCmd].Fields);
        FormPos := Length(FormValues[FormField]);
      end;
    kEnter:
      SubmitForm;
    kF3, kEsc, kF12:
      Back;
    kF1:
      begin
        Msg := Commands[FormCmd].Code + ': ' + UpperCase(Commands[FormCmd].Help);
        MsgBad := False;
      end;
  else
    S := FormValues[FormField];
    EditString(S, FormPos, K, FIELD_WIDTH);
    FormValues[FormField] := S;
  end;
end;

procedure CommandKey(const K: TKey);
var
  L: string;
begin
  case K.Kind of
    kEnter:
      begin
        L := CmdLine;
        CmdLine := '';
        CmdPos := 0;
        RunLine(L);
      end;
    kF1:
      RunLine('HELP');
    kF3, kEsc:
      Back;
    kF5:
      if LastLine <> '' then RunLine(LastLine);
    kF7, kPgUp:
      begin
        Top := Top - BodyRows;
        if Top < 0 then Top := 0;
      end;
    kF8, kPgDn:
      if Top + BodyRows < Body.Count then Top := Top + BodyRows;
    kF12:
      begin
        ShowMenu;
        Msg := '';
      end;
    kUp:
      if Top > 0 then Dec(Top);
    kDown:
      if Top + BodyRows < Body.Count then Inc(Top);
  else
    EditString(CmdLine, CmdPos, K, Cols - 17);
  end;
end;

procedure RunScreen;
var
  K: TKey;
  A: TStringList;
  SavedPrompt: TSecretPrompt;
begin
  if not (StdinIsTerminal and StdoutIsTerminal) then
  begin
    WriteLn('full-screen mode needs a terminal (use docker compose run -it, or ssh -t)');
    Exit;
  end;
  Body := TStringList.Create;
  FormValues := TStringList.Create;
  A := TStringList.Create;
  SavedPrompt := SecretPrompt;
  SecretPrompt := nil;  { no line-mode prompts while the screen is raw }
  Write(ESC + '[?1049h' + ESC + '[2J');
  EnterRawMode;
  try
    CmdLine := '';
    CmdPos := 0;
    QuitRequested := False;
    RefreshBankInfo;
    ShowMenu;
    Msg := 'WELCOME.  F1 = HELP.';
    MsgBad := False;
    if (Session.Token = '') and (BankStatus = 'OPEN') then
    begin
      A.Values['OPR'] := GetEnvironmentVariable('MAREX_OPERATOR');
      OpenForm(FindCommand('SIGN'), A);
      PrevMode := mMenu;
      Msg := 'SIGN ON TO MAREX.  ENTER YOUR OPERATOR ID AND PASSWORD.';
    end
    else if BankStatus <> 'OPEN' then
    begin
      Msg := 'THE BANK IS NOT INSTALLED YET.  TYPE  SETU  TO INSTALL IT.';
      MsgBad := True;
    end;
    while not QuitRequested do
    begin
      Render;
      K := ReadKey;
      if (K.Kind = kEof) or (K.Kind = kCtrlC) then
        Break;
      if Mode = mForm then
        FormKey(K)
      else
        CommandKey(K);
    end;
  finally
    LeaveRawMode;
    Write(C_RESET + ESC + '[?25h' + ESC + '[2J' + ESC + '[?1049l');
    Flush(Output);
    SignOffQuietly;
    WriteLn(' MAREX CONSOLE: SIGNED OFF.');
    SecretPrompt := SavedPrompt;
    Body.Free;
    FormValues.Free;
    A.Free;
  end;
end;

end.
