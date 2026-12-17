unit Logger;

{ Structured logging in "logfmt": one line per event, key=value pairs.

    2026-12-16T22:44:20.123Z level=INFO comp=cbs evt=msg_in mti=0200 stan=000042

  Every line is greppable by a human and parseable by a log shipper
  (Loki, Elasticsearch...). Thread-safe: connection threads share stdout. }

{$mode objfpc}{$H+}

interface

procedure Log(const Level, Event: string; const KeyValues: array of string);
procedure LogInfo(const Event: string; const KeyValues: array of string);
procedure LogWarn(const Event: string; const KeyValues: array of string);
procedure LogError(const Event: string; const KeyValues: array of string);
procedure LogDebug(const Event: string; const KeyValues: array of string);

{ Minimum level written: DEBUG, INFO (default), WARN or ERROR. Changed at run
  time by the operator console (0600 / 995000); a restart resets it. }
function SetLogLevel(const Level: string): Boolean;
function GetLogLevel: string;

function UtcTimestamp: string;

implementation

uses SysUtils, DateUtils, SyncObjs;

var
  LogLock: TCriticalSection;
  MinRank: Integer = 1;

function LevelRank(const Level: string): Integer;
begin
  case Level of
    'DEBUG': Result := 0;
    'INFO':  Result := 1;
    'WARN':  Result := 2;
    'ERROR': Result := 3;
  else
    Result := -1;
  end;
end;

function SetLogLevel(const Level: string): Boolean;
var
  R: Integer;
begin
  R := LevelRank(UpperCase(Level));
  Result := R >= 0;
  if Result then
    MinRank := R;
end;

function GetLogLevel: string;
const
  Names: array[0..3] of string = ('DEBUG', 'INFO', 'WARN', 'ERROR');
begin
  Result := Names[MinRank];
end;

function UtcTimestamp: string;
begin
  Result := FormatDateTime('yyyy-mm-dd"T"hh:nn:ss.zzz"Z"', LocalTimeToUniversal(Now));
end;

function QuoteValue(const V: string): string;
begin
  if V = '' then
    Exit('""');
  if (Pos(' ', V) > 0) or (Pos('"', V) > 0) or (Pos('=', V) > 0) then
    Result := '"' + StringReplace(V, '"', '\"', [rfReplaceAll]) + '"'
  else
    Result := V;
end;

procedure Log(const Level, Event: string; const KeyValues: array of string);
var
  Line: string;
  i: Integer;
begin
  if LevelRank(Level) < MinRank then
    Exit;
  Line := UtcTimestamp + ' level=' + Level + ' comp=cbs evt=' + Event;
  i := 0;
  while i < High(KeyValues) do
  begin
    Line := Line + ' ' + KeyValues[i] + '=' + QuoteValue(KeyValues[i + 1]);
    Inc(i, 2);
  end;
  LogLock.Acquire;
  try
    WriteLn(Line);
    Flush(Output);
  finally
    LogLock.Release;
  end;
end;

procedure LogInfo(const Event: string; const KeyValues: array of string);
begin
  Log('INFO', Event, KeyValues);
end;

procedure LogWarn(const Event: string; const KeyValues: array of string);
begin
  Log('WARN', Event, KeyValues);
end;

procedure LogError(const Event: string; const KeyValues: array of string);
begin
  Log('ERROR', Event, KeyValues);
end;

procedure LogDebug(const Event: string; const KeyValues: array of string);
begin
  Log('DEBUG', Event, KeyValues);
end;

initialization
  LogLock := TCriticalSection.Create;

finalization
  LogLock.Free;

end.
