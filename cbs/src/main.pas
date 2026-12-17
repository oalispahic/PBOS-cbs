program cbsd;

{ MAREX core banking system daemon.

  Listens for ISO 8583 messages over TCP (2-byte length framing), processes
  them one at a time against PostgreSQL, and answers. See docs/architecture.md. }

{$mode objfpc}{$H+}

uses
  {$IFDEF UNIX}cthreads, BaseUnix,{$ENDIF}
  SysUtils, postgres3dyn, Config, Logger, Journal, IsoSpec, DbConn, Processor, MsgLog, CbsState, SysState, Server;

var
  Cfg: TCbsConfig;
  BusinessDb, LogDb: TDb;

procedure Banner;
begin
  WriteLn('==================================================================');
  WriteLn('  MAREX BANKING SYSTEM  -  CORE BANKING SYSTEM (CBS)  v', CBS_VERSION);
  WriteLn('  CURRENCY BAM (977)  ISO 8583:1987 ASCII  BANK PARAMETERS FROM DATABASE');
  WriteLn('==================================================================');
end;

begin
  {$IFDEF UNIX}
  { a peer hanging up mid-write must not kill the bank }
  fpSignal(SIGPIPE, SignalHandler(SIG_IGN));
  {$ENDIF}
  Banner;
  Cfg := LoadConfig;
  DangerZoneEnabled := Cfg.DangerZone;
  if DangerZoneEnabled then
    LogWarn('danger_zone_enabled', ['note', 'the bank can be scrapped (0600/909000); set CBS_DANGER_ZONE=0 to disable']);

  try
    LoadIsoSpec(Cfg.SpecPath);
  except
    on E: Exception do
    begin
      LogError('spec_load_failed', ['path', Cfg.SpecPath, 'error', E.Message]);
      Halt(2);
    end;
  end;
  LogInfo('spec_loaded', ['path', Cfg.SpecPath, 'fields', IntToStr(DefinedFieldCount)]);

  InitJournal(Cfg.JournalDir);
  LogInfo('journal_ready', ['dir', Cfg.JournalDir]);

  if Cfg.LibPqPath <> '' then
    try
      InitialisePostgres3(Cfg.LibPqPath);
      LogInfo('libpq_loaded', ['path', Cfg.LibPqPath]);
    except
      on E: Exception do
        LogError('libpq_load_failed', ['path', Cfg.LibPqPath, 'error', E.Message]);
    end;

  BusinessDb := TDb.Create(Cfg.DbHost, Cfg.DbPort, Cfg.DbName, Cfg.DbUser, Cfg.DbPassword, 'pbos-cbs');
  LogDb := TDb.Create(Cfg.DbHost, Cfg.DbPort, Cfg.DbName, Cfg.DbUser, Cfg.DbPassword, 'pbos-cbs-msglog');
  try
    BusinessDb.EnsureConnected;
    LogInfo('db_connected', ['host', Cfg.DbHost, 'db', Cfg.DbName, 'user', Cfg.DbUser]);
  except
    { Start anyway: requests are answered 91 (issuer inoperative) until the
      database comes back, and the monitor shows exactly that. }
    on E: Exception do
      LogWarn('db_unavailable_at_startup', ['error', E.Message]);
  end;

  InitMessageLog(LogDb);
  Processor_ := TProcessor.Create(BusinessDb);
  try
    RunServer(Cfg.ListenHost, Cfg.ListenPort);
  except
    on E: Exception do
    begin
      LogError('server_failed', ['error', E.Message]);
      Halt(1);
    end;
  end;
end.
