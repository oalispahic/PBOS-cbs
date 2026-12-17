unit Server;

{ TCP server. One thread per connection reads frames; a single global lock
  makes the bank process exactly one request at a time.

  Serial processing is a deliberate design choice, not a shortcut: with one
  request in flight there can be no race between two payments spending the
  same balance. Real cores scale out with careful locking; a friend-group
  bank does a few transactions per minute and gets correctness for free. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, ssockets;

procedure RunServer(const Host: string; Port: Integer);

implementation

uses SyncObjs, sockets, {$IFDEF UNIX}BaseUnix, Unix,{$ENDIF}
     Logger, Wire, Iso8583, CbsErrors, Processor, MsgLog, CbsState, SysState;

type
  TConnectionThread = class(TThread)
  private
    FStream: TSocketStream;
    FPeer: string;
    function ProcessOne(const Raw: string): string;
  protected
    procedure Execute; override;
  public
    constructor Create(AStream: TSocketStream);
  end;

  TAcceptor = class
    procedure OnConnect(Sender: TObject; Data: TSocketStream);
  end;

var
  ProcessLock: TCriticalSection;

function MicroNow: Int64;
{$IFDEF UNIX}
var
  TV: TTimeVal;
begin
  fpgettimeofday(@TV, nil);
  Result := Int64(TV.tv_sec) * 1000000 + TV.tv_usec;
end;
{$ELSE}
begin
  Result := Round(Now * 86400000000.0);
end;
{$ENDIF}

constructor TConnectionThread.Create(AStream: TSocketStream);
begin
  FStream := AStream;
  FPeer := NetAddrToStr(AStream.RemoteAddress.sin_addr) + ':' + IntToStr(NToHs(AStream.RemoteAddress.sin_port));
  FreeOnTerminate := True;
  inherited Create(False);
end;

function TConnectionThread.ProcessOne(const Raw: string): string;
var
  Req, Resp: TIsoMessage;
  T0, Elapsed: Int64;
begin
  Result := '';
  Req := TIsoMessage.Create;
  Resp := nil;
  try
    try
      Req.Unpack(Raw);
    except
      on E: EIsoFormat do
      begin
        LogUnparseable(FPeer, Raw, E.Message);
        { if at least the MTI is readable, answer "30 format error" }
        if (Length(Raw) >= 4) and IsDigits(Copy(Raw, 1, 4)) and (Raw[3] in ['0', '2', '4', '6', '8']) then
        begin
          Resp := TIsoMessage.Create;
          Resp.MTI := Copy(Raw, 1, 2) + Chr(Ord(Raw[3]) + 1) + Raw[4];
          Resp.SetField(39, RC_FORMAT_ERROR);
          Result := Resp.Pack;
        end;
        Exit;
      end;
    end;

    LogMessage('IN', FPeer, Req, '', -1, 0);
    LogDebug('msg_in_fields', ['peer', FPeer, 'fields', Req.Summary]);
    T0 := MicroNow;
    Resp := Processor_.Handle(Req);
    Elapsed := MicroNow - T0;
    try
      Result := Resp.Pack;
    except
      on E: Exception do
      begin
        LogError('response_pack_failed', ['error', E.Message]);
        Resp.Free;
        Resp := TIsoMessage.Create;
        Resp.MTI := Req.ResponseMTI;
        Resp.SetField(39, RC_SYSTEM_ERROR);
        Result := Resp.Pack;
      end;
    end;
    LogMessage('OUT', FPeer, Resp, Processor_.TraceText, Elapsed, Processor_.LastTransactionId);
    LogDebug('msg_out_trace', ['peer', FPeer, 'fields', Resp.Summary, 'trace',
      StringReplace(Processor_.TraceText, LineEnding, ' | ', [rfReplaceAll])]);
  finally
    Req.Free;
    Resp.Free;
  end;
end;

procedure TConnectionThread.Execute;
var
  Raw, Answer: string;
begin
  LogInfo('conn_open', ['peer', FPeer]);
  ConnectionOpened(FPeer);
  try
    try
      while not Terminated do
      begin
        if not ReadFrame(FStream, Raw) then
          Break;
        ProcessLock.Acquire;
        try
          Answer := ProcessOne(Raw);
        finally
          ProcessLock.Release;
        end;
        if Answer = '' then
        begin
          LogWarn('conn_drop', ['peer', FPeer, 'reason', 'unreadable message']);
          Break;
        end;
        WriteFrame(FStream, Answer);
      end;
    except
      on E: Exception do
        LogWarn('conn_error', ['peer', FPeer, 'error', E.Message]);
    end;
  finally
    LogInfo('conn_close', ['peer', FPeer]);
    ConnectionClosed(FPeer);
    FStream.Free;
  end;
end;

procedure TAcceptor.OnConnect(Sender: TObject; Data: TSocketStream);
begin
  TConnectionThread.Create(Data);
end;

procedure RunServer(const Host: string; Port: Integer);
var
  Srv: TInetServer;
  Acceptor: TAcceptor;
begin
  Acceptor := TAcceptor.Create;
  Srv := TInetServer.Create(Host, Port);
  try
    Srv.ReuseAddress := True;
    Srv.OnConnect := @Acceptor.OnConnect;
    Srv.Bind;
    Srv.Listen;
    LogInfo('listening', ['host', Host, 'port', IntToStr(Port)]);
    Srv.StartAccepting;
  finally
    Srv.Free;
    Acceptor.Free;
  end;
end;

initialization
  ProcessLock := TCriticalSection.Create;

finalization
  ProcessLock.Free;

end.
