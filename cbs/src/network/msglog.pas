unit MsgLog;

{ Writes every message in and out of the CBS to three places:
    - stdout (structured log line)       -> docker logs, log shippers
    - the journal file                   -> independent of the database
    - the message_log table              -> the back-office message trace

  It uses its own database connection, so a request that is rolled back
  still leaves its trace. A failure to log never fails a transaction. }

{$mode objfpc}{$H+}

interface

uses SysUtils, DbConn, Iso8583;

procedure InitMessageLog(ADb: TDb);
procedure LogMessage(const Direction, Peer: string; Msg: TIsoMessage; const ProcessingTrace: string;
  ElapsedUs, TransactionId: Int64);
procedure LogUnparseable(const Peer, Raw, Reason: string);

implementation

uses Logger, Journal;

var
  LogDb: TDb = nil;

procedure InitMessageLog(ADb: TDb);
begin
  LogDb := ADb;
end;

procedure InsertRow(const Direction, Peer, MTI, ProcCode, Stan, Rrn, Tid, Acquirer, Rc, FieldsJson,
  ProcessingTrace: string; ElapsedUs, TransactionId: Int64);
begin
  if LogDb = nil then
    Exit;
  try
    LogDb.StartTx;
    LogDb.Exec(
      'INSERT INTO message_log (direction, peer, mti, processing_code, stan, rrn, terminal_id, acquirer_id, ' +
      '  response_code, fields, processing_trace, elapsed_us, transaction_id) ' +
      'VALUES (:p1, :p2, NULLIF(:p3, ''''), NULLIF(:p4, ''''), NULLIF(:p5, ''''), NULLIF(:p6, ''''), ' +
      '  NULLIF(:p7, ''''), NULLIF(:p8, ''''), NULLIF(:p9, ''''), CAST(NULLIF(:p10, '''') AS jsonb), ' +
      '  NULLIF(:p11, ''''), NULLIF(:p12, -1), NULLIF(:p13, 0))',
      [Direction, Copy(Peer, 1, 60), Copy(MTI, 1, 4), Copy(ProcCode, 1, 6), Copy(Stan, 1, 6), Copy(Rrn, 1, 12),
       Copy(Tid, 1, 8), Copy(Acquirer, 1, 11), Copy(Rc, 1, 2), FieldsJson, ProcessingTrace, ElapsedUs,
       TransactionId]);
    LogDb.Commit;
  except
    on E: Exception do
    begin
      LogDb.Disconnect;
      LogWarn('message_log_write_failed', ['error', E.Message]);
    end;
  end;
end;

procedure LogMessage(const Direction, Peer: string; Msg: TIsoMessage; const ProcessingTrace: string;
  ElapsedUs, TransactionId: Int64);
var
  Event: string;
begin
  if Direction = 'IN' then Event := 'msg_in' else Event := 'msg_out';
  if Direction = 'IN' then
    LogInfo(Event, ['peer', Peer, 'mti', Msg.MTI, 'proc', Msg.F(3), 'stan', Msg.F(11), 'rrn', Msg.F(37),
      'tid', Msg.F(41), 'amount', Msg.F(4)])
  else
    LogInfo(Event, ['peer', Peer, 'mti', Msg.MTI, 'stan', Msg.F(11), 'rrn', Msg.F(37), 'tid', Msg.F(41),
      'rc', Msg.F(39), 'elapsed_us', IntToStr(ElapsedUs), 'tx', IntToStr(TransactionId)]);
  JournalWrite(Direction, Msg.MTI, Msg.F(41), Msg.F(11), Msg.F(37), Msg.F(39), Msg.Summary);
  InsertRow(Direction, Peer, Msg.MTI, Msg.F(3), Msg.F(11), Msg.F(37), Msg.F(41), Msg.F(32), Msg.F(39),
    Msg.ToJSON, ProcessingTrace, ElapsedUs, TransactionId);
end;

procedure LogUnparseable(const Peer, Raw, Reason: string);
begin
  LogWarn('format_error', ['peer', Peer, 'reason', Reason, 'bytes', IntToStr(Length(Raw))]);
  JournalWrite('IN', Copy(Raw, 1, 4), '', '', '', '30', 'UNPARSEABLE: ' + Reason);
  InsertRow('IN', Peer, '', '', '', '', '', '', '30', '', 'FORMAT ERROR: ' + Reason, -1, 0);
end;

end.
