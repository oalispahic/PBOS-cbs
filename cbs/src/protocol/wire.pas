unit Wire;

{ TCP framing. TCP is a byte stream, not a message stream, so each message
  is preceded by a 2-byte big-endian length header (the most common framing
  on real ISO 8583 host links). }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils;

{ Returns False when the peer closed the connection cleanly. }
function ReadFrame(S: TStream; out Data: string): Boolean;
procedure WriteFrame(S: TStream; const Data: string);

implementation

function ReadExact(S: TStream; var Buffer; Count: Integer): Boolean;
var
  Got, N: Integer;
  P: PByte;
begin
  P := @Buffer;
  Got := 0;
  while Got < Count do
  begin
    N := S.Read(P[Got], Count - Got);
    if N <= 0 then
      Exit(False);
    Inc(Got, N);
  end;
  Result := True;
end;

function ReadFrame(S: TStream; out Data: string): Boolean;
var
  Header: array[0..1] of Byte;
  Len: Integer;
begin
  Data := '';
  if not ReadExact(S, Header, 2) then
    Exit(False);
  Len := (Header[0] shl 8) or Header[1];
  SetLength(Data, Len);
  if Len > 0 then
    if not ReadExact(S, Data[1], Len) then
      Exit(False);
  Result := True;
end;

procedure WriteFrame(S: TStream; const Data: string);
var
  Buffer: string;
  Sent, N: Integer;
begin
  if Length(Data) > 65535 then
    raise Exception.Create('frame larger than 65535 bytes');
  Buffer := Chr(Length(Data) shr 8) + Chr(Length(Data) and $FF) + Data;
  Sent := 0;
  while Sent < Length(Buffer) do
  begin
    N := S.Write(Buffer[Sent + 1], Length(Buffer) - Sent);
    if N <= 0 then
      raise Exception.Create('connection closed while writing');
    Inc(Sent, N);
  end;
end;

end.
