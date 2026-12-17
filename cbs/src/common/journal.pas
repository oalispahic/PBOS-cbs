unit Journal;

{ The transaction journal: a plain, fixed-width text file with one line per
  message in and out of the CBS, one file per calendar day.

  Mainframe-era cores (CICS and friends) journal every request before and
  after processing. If the database is ever lost or disputed, the journal is
  the independent record of what the bank was asked and what it answered.
  It is written even when the database is down.

  Layout (columns are fixed, PAN masked):
    timestamp(24) dir(4) mti(5) terminal(9) stan(7) rrn(13) rc(3) fields... }

{$mode objfpc}{$H+}

interface

procedure InitJournal(const Directory: string);
procedure JournalWrite(const Direction, MTI, TerminalId, Stan, Rrn, ResponseCode, Fields: string);
{ Moves every journal file into a sub-folder named Tag (used when the bank is
  scrapped: the old bank's journal is kept, out of the new bank's way).
  Returns the number of files moved. }
function ArchiveJournal(const Tag: string): Integer;

implementation

uses SysUtils, SyncObjs, Logger;

var
  JournalLock: TCriticalSection;
  JournalDirectory: string = './journal';

function Pad(const S: string; Width: Integer): string;
begin
  Result := Copy(S, 1, Width);
  while Length(Result) < Width do
    Result := Result + ' ';
end;

procedure InitJournal(const Directory: string);
begin
  JournalDirectory := ExcludeTrailingPathDelimiter(Directory);
  if not DirectoryExists(JournalDirectory) then
    ForceDirectories(JournalDirectory);
end;

procedure JournalWrite(const Direction, MTI, TerminalId, Stan, Rrn, ResponseCode, Fields: string);
var
  F: TextFile;
  FileName, Line: string;
begin
  FileName := JournalDirectory + DirectorySeparator +
              'CBS-' + FormatDateTime('yyyymmdd', Now) + '.jnl';
  Line := Pad(UtcTimestamp, 24) + ' ' + Pad(Direction, 3) + ' ' + Pad(MTI, 4) + ' ' +
          Pad(TerminalId, 8) + ' ' + Pad(Stan, 6) + ' ' + Pad(Rrn, 12) + ' ' +
          Pad(ResponseCode, 2) + ' ' + Fields;
  JournalLock.Acquire;
  try
    try
      AssignFile(F, FileName);
      if FileExists(FileName) then
        Append(F)
      else
        Rewrite(F);
      WriteLn(F, Line);
      CloseFile(F);
    except
      on E: Exception do
        LogError('journal_write_failed', ['file', FileName, 'error', E.Message]);
    end;
  finally
    JournalLock.Release;
  end;
end;

function ArchiveJournal(const Tag: string): Integer;
var
  SR: TSearchRec;
  Target: string;
begin
  Result := 0;
  Target := JournalDirectory + DirectorySeparator + Tag;
  JournalLock.Acquire;
  try
    ForceDirectories(Target);
    if FindFirst(JournalDirectory + DirectorySeparator + '*.jnl', faAnyFile, SR) = 0 then
    try
      repeat
        if RenameFile(JournalDirectory + DirectorySeparator + SR.Name, Target + DirectorySeparator + SR.Name) then
          Inc(Result);
      until FindNext(SR) <> 0;
    finally
      FindClose(SR);
    end;
  finally
    JournalLock.Release;
  end;
end;

initialization
  JournalLock := TCriticalSection.Create;

finalization
  JournalLock.Free;

end.
