unit ConTerm;

{ Terminal handling for the operator console: is this a real terminal,
  read a password without echo, raw keyboard input for the full-screen mode
  (function keys arrive as escape sequences), and the window size. }

{$mode objfpc}{$H+}

interface

type
  TKeyKind = (kChar, kEnter, kTab, kBackTab, kBackspace, kDelete, kEsc, kUp, kDown, kLeft, kRight,
              kHome, kEnd, kPgUp, kPgDn, kF1, kF2, kF3, kF4, kF5, kF6, kF7, kF8, kF9, kF10, kF11, kF12,
              kCtrlC, kUnknown, kEof);

  TKey = record
    Kind: TKeyKind;
    Ch: Char;
  end;

function StdinIsTerminal: Boolean;
function StdoutIsTerminal: Boolean;
{ Prompts and reads a line with echo switched off (when on a terminal). }
function ReadSecret(const Prompt: string): string;
procedure EnterRawMode;
procedure LeaveRawMode;
function ReadKey: TKey;
procedure TerminalSize(out Rows, Cols: Integer);

implementation

uses SysUtils, BaseUnix, termio;

var
  Saved: Termios;
  RawActive: Boolean = False;

function StdinIsTerminal: Boolean;
begin
  Result := IsATTY(0) = 1;
end;

function StdoutIsTerminal: Boolean;
begin
  Result := IsATTY(1) = 1;
end;

function ReadSecret(const Prompt: string): string;
var
  T, Old: Termios;
  OnTty: Boolean;
begin
  Write(Prompt);
  Flush(Output);
  OnTty := StdinIsTerminal;
  if OnTty then
  begin
    TCGetAttr(0, Old);
    T := Old;
    T.c_lflag := T.c_lflag and not ECHO;
    TCSetAttr(0, TCSANOW, T);
  end;
  try
    if EOF(Input) then
      Result := ''
    else
      ReadLn(Result);
  finally
    if OnTty then
    begin
      TCSetAttr(0, TCSANOW, Old);
      WriteLn;
    end;
  end;
end;

procedure EnterRawMode;
var
  T: Termios;
begin
  if RawActive or not StdinIsTerminal then
    Exit;
  TCGetAttr(0, Saved);
  T := Saved;
  CFMakeRaw(T);
  { keep output post-processing, so "\n" still returns the carriage }
  T.c_oflag := Saved.c_oflag;
  TCSetAttr(0, TCSANOW, T);
  RawActive := True;
end;

procedure LeaveRawMode;
begin
  if not RawActive then
    Exit;
  TCSetAttr(0, TCSANOW, Saved);
  RawActive := False;
end;

{ Is another byte waiting within Ms milliseconds? Separates a lone ESC key
  from the start of an escape sequence. }
function ByteWaiting(Ms: Integer): Boolean;
var
  FDs: TFDSet;
begin
  fpFD_ZERO(FDs);
  fpFD_SET(0, FDs);
  Result := fpSelect(1, @FDs, nil, nil, Ms) > 0;
end;

function ReadByte(out B: Char): Boolean;
begin
  Result := fpRead(0, B, 1) = 1;
end;

function ReadKey: TKey;
var
  B, B2: Char;
  Seq: string;
begin
  Result.Kind := kUnknown;
  Result.Ch := #0;
  if not ReadByte(B) then
  begin
    Result.Kind := kEof;
    Exit;
  end;
  case B of
    #13, #10: Result.Kind := kEnter;
    #9: Result.Kind := kTab;
    #127, #8: Result.Kind := kBackspace;
    #3: Result.Kind := kCtrlC;
    #27:
      begin
        if not ByteWaiting(40) then
        begin
          Result.Kind := kEsc;
          Exit;
        end;
        ReadByte(B2);
        if B2 = 'O' then
        begin
          ReadByte(B2);
          case B2 of
            'P': Result.Kind := kF1;
            'Q': Result.Kind := kF2;
            'R': Result.Kind := kF3;
            'S': Result.Kind := kF4;
            'H': Result.Kind := kHome;
            'F': Result.Kind := kEnd;
          end;
          Exit;
        end;
        if B2 <> '[' then
          Exit;
        Seq := '';
        repeat
          if not ReadByte(B2) then
            Exit;
          Seq := Seq + B2;
        until (B2 in ['A'..'Z', 'a'..'z', '~']) or (Length(Seq) > 8);
        case Seq of
          'A': Result.Kind := kUp;
          'B': Result.Kind := kDown;
          'C': Result.Kind := kRight;
          'D': Result.Kind := kLeft;
          'H', '1~', '7~': Result.Kind := kHome;
          'F', '4~', '8~': Result.Kind := kEnd;
          'Z': Result.Kind := kBackTab;
          '3~': Result.Kind := kDelete;
          '5~': Result.Kind := kPgUp;
          '6~': Result.Kind := kPgDn;
          '11~': Result.Kind := kF1;
          '12~': Result.Kind := kF2;
          '13~': Result.Kind := kF3;
          '14~': Result.Kind := kF4;
          '15~': Result.Kind := kF5;
          '17~': Result.Kind := kF6;
          '18~': Result.Kind := kF7;
          '19~': Result.Kind := kF8;
          '20~': Result.Kind := kF9;
          '21~': Result.Kind := kF10;
          '23~': Result.Kind := kF11;
          '24~': Result.Kind := kF12;
        end;
      end;
  else
    if B >= ' ' then
    begin
      Result.Kind := kChar;
      Result.Ch := B;
    end;
  end;
end;

procedure TerminalSize(out Rows, Cols: Integer);
var
  WS: TWinSize;
begin
  Rows := 24;
  Cols := 80;
  if fpIOCtl(1, TIOCGWINSZ, @WS) = 0 then
  begin
    if WS.ws_row >= 24 then
      Rows := WS.ws_row;
    if WS.ws_col >= 80 then
      Cols := WS.ws_col;
  end;
end;

finalization
  LeaveRawMode;

end.
