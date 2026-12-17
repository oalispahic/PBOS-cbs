unit Config;

{ Runtime configuration, read from environment variables (12-factor style),
  so the same binary runs on a laptop and in a container. }

{$mode objfpc}{$H+}

interface

type
  TCbsConfig = record
    ListenHost: string;
    ListenPort: Integer;
    DbHost: string;
    DbPort: Integer;
    DbName: string;
    DbUser: string;
    DbPassword: string;
    SpecPath: string;
    JournalDir: string;
    { CBS_DANGER_ZONE=1 allows "scrap the bank" (0600 / 909000). Leave it
      off once the bank holds anything you care about. }
    DangerZone: Boolean;
    { Path or file name of the PostgreSQL client library. Empty = let SQLdb
      look for its default name ("libpq.so" / "libpq.dylib"). Debian ships
      only libpq.so.5, and macOS hides Homebrew's copy, so set it there. }
    LibPqPath: string;
  end;

function LoadConfig: TCbsConfig;

implementation

uses SysUtils;

function Env(const Name, Default: string): string;
begin
  Result := GetEnvironmentVariable(Name);
  if Result = '' then
    Result := Default;
end;

function LoadConfig: TCbsConfig;
begin
  Result.ListenHost := Env('CBS_LISTEN_HOST', '127.0.0.1');
  Result.ListenPort := StrToIntDef(Env('CBS_PORT', '7000'), 7000);
  Result.DbHost     := Env('CBS_DB_HOST', '127.0.0.1');
  Result.DbPort     := StrToIntDef(Env('CBS_DB_PORT', '5432'), 5432);
  Result.DbName     := Env('CBS_DB_NAME', 'pbos');
  Result.DbUser     := Env('CBS_DB_USER', 'pbos_cbs');
  Result.DbPassword := Env('CBS_DB_PASSWORD', '');
  Result.SpecPath   := Env('CBS_SPEC_PATH', '../spec/iso8583/fields.json');
  Result.JournalDir := Env('CBS_JOURNAL_DIR', './journal');
  Result.DangerZone := Env('CBS_DANGER_ZONE', '0') = '1';
  Result.LibPqPath  := Env('CBS_LIBPQ_PATH', '');
end;

end.
