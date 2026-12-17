unit Iso8583;

{ ISO 8583 message: pack to / unpack from the PBOS ASCII wire format.

    MTI(4) + primary bitmap(16 hex) [+ secondary bitmap(16 hex)] + fields

  Bit 1 of the primary bitmap says a secondary bitmap follows (fields 65-128).
  Fixed numeric fields are left-padded with zeros, fixed alphanumeric fields
  right-padded with spaces. LLVAR / LLLVAR fields carry their length as 2 / 3
  ASCII digits in front of the value. Field layouts come from IsoSpec. }

{$mode objfpc}{$H+}

interface

uses SysUtils, IsoSpec, CbsErrors;

type
  TIsoMessage = class
  private
    FValues: array[1..128] of string;
    FPresent: array[1..128] of Boolean;
  public
    MTI: string;
    procedure SetField(N: Integer; const Value: string);
    procedure ClearField(N: Integer);
    function Has(N: Integer): Boolean;
    function Raw(N: Integer): string;
    { Trimmed value, or '' when absent. }
    function F(N: Integer): string;
    function Pack: string;
    procedure Unpack(const Data: string);
    { Decoded fields as JSON, sensitive fields masked. }
    function ToJSON: string;
    { One-line "f2=... f3=..." form, sensitive fields masked. }
    function Summary: string;
    function ResponseMTI: string;
  end;

function MaskPan(const Pan: string): string;
function MaskedValue(N: Integer; const V: string): string;
function IsDigits(const S: string): Boolean;

implementation

uses fpjson;

const
  HexChars: array[0..15] of Char = '0123456789ABCDEF';

function IsDigits(const S: string): Boolean;
var
  i: Integer;
begin
  Result := S <> '';
  for i := 1 to Length(S) do
    if not (S[i] in ['0'..'9']) then
      Exit(False);
end;

function ZeroPad(Value, Width: Integer): string;
begin
  Result := IntToStr(Value);
  while Length(Result) < Width do
    Result := '0' + Result;
end;

function MaskPan(const Pan: string): string;
begin
  if Length(Pan) < 10 then
    Exit(StringOfChar('*', Length(Pan)));
  Result := Copy(Pan, 1, 6) + StringOfChar('*', Length(Pan) - 10) + Copy(Pan, Length(Pan) - 3, 4);
end;

{ Field 48 can carry an operator's password (PWD=) or session token (SES=):
  those values never reach a log, the journal or the message log. }
function MaskSecrets48(const V: string): string;
var
  Parts: TStringArray;
  i, P: Integer;
  Key: string;
begin
  Parts := V.Split([';']);
  Result := '';
  for i := 0 to High(Parts) do
  begin
    P := Pos('=', Parts[i]);
    if P > 0 then
    begin
      Key := UpperCase(Trim(Copy(Parts[i], 1, P - 1)));
      if (Key = 'PWD') or (Key = 'SES') then
        Parts[i] := Copy(Parts[i], 1, P) + '****';
    end;
    if i > 0 then
      Result := Result + ';';
    Result := Result + Parts[i];
  end;
end;

function MaskedValue(N: Integer; const V: string): string;
begin
  if (N >= 1) and (N <= 128) and FieldSpecs[N].Sensitive then
    Result := MaskPan(Trim(V))
  else if N = 48 then
    Result := MaskSecrets48(V)
  else
    Result := V;
end;

{ ---- TIsoMessage ---- }

procedure TIsoMessage.SetField(N: Integer; const Value: string);
begin
  if (N < 2) or (N > 128) then
    raise EIsoFormat.CreateFmt('field %d out of range', [N]);
  FValues[N] := Value;
  FPresent[N] := True;
end;

procedure TIsoMessage.ClearField(N: Integer);
begin
  FValues[N] := '';
  FPresent[N] := False;
end;

function TIsoMessage.Has(N: Integer): Boolean;
begin
  Result := (N >= 2) and (N <= 128) and FPresent[N];
end;

function TIsoMessage.Raw(N: Integer): string;
begin
  if Has(N) then
    Result := FValues[N]
  else
    Result := '';
end;

function TIsoMessage.F(N: Integer): string;
begin
  Result := Trim(Raw(N));
end;

function TIsoMessage.ResponseMTI: string;
begin
  Result := Copy(MTI, 1, 2) + Chr(Ord(MTI[3]) + 1) + MTI[4];
end;

function TIsoMessage.Pack: string;
var
  Bits: array[1..128] of Boolean;
  i, Nibble, k, V: Integer;
  Body, Value, Bitmap: string;
  Spec: TFieldSpec;
begin
  if (Length(MTI) <> 4) or not IsDigits(MTI) then
    raise EIsoFormat.Create('MTI must be 4 digits');

  for i := 1 to 128 do
    Bits[i] := (i >= 2) and FPresent[i];
  for i := 65 to 128 do
    if Bits[i] then
      Bits[1] := True;

  Body := '';
  for i := 2 to 128 do
  begin
    if not Bits[i] then
      Continue;
    Spec := FieldSpecs[i];
    if not Spec.Defined then
      raise EIsoFormat.CreateFmt('field %d is not defined in the spec', [i]);
    Value := FValues[i];
    if Length(Value) > Spec.Length then
      raise EIsoFormat.CreateFmt('field %d is %d long, max %d', [i, Length(Value), Spec.Length]);
    if (Spec.FieldType = 'n') and (Value <> '') and not IsDigits(Value) then
      raise EIsoFormat.CreateFmt('field %d must be numeric', [i]);
    if Spec.PrefixLen = 0 then
    begin
      if Spec.FieldType = 'n' then
        Value := StringOfChar('0', Spec.Length - Length(Value)) + Value
      else
        Value := Value + StringOfChar(' ', Spec.Length - Length(Value));
    end
    else
      Value := ZeroPad(Length(Value), Spec.PrefixLen) + Value;
    Body := Body + Value;
  end;

  Bitmap := '';
  for Nibble := 0 to 31 do
  begin
    if (Nibble >= 16) and not Bits[1] then
      Break;
    V := 0;
    for k := 0 to 3 do
      if Bits[Nibble * 4 + k + 1] then
        V := V or (8 shr k);
    Bitmap := Bitmap + HexChars[V];
  end;

  Result := MTI + Bitmap + Body;
end;

procedure TIsoMessage.Unpack(const Data: string);
var
  Bits: array[1..128] of Boolean;
  P, i, k, Nibble, V, Len, BitmapChars: Integer;
  Spec: TFieldSpec;
  LenText, Value: string;
begin
  for i := 1 to 128 do
  begin
    FPresent[i] := False;
    FValues[i] := '';
    Bits[i] := False;
  end;

  if Length(Data) < 20 then
    raise EIsoFormat.Create('message too short');
  MTI := Copy(Data, 1, 4);
  if not IsDigits(MTI) then
    raise EIsoFormat.Create('MTI must be 4 digits');

  { primary bitmap, then secondary if bit 1 is set }
  BitmapChars := 16;
  P := 5;
  Nibble := 0;
  while Nibble < BitmapChars do
  begin
    V := Pos(UpCase(Data[P + Nibble]), HexChars) - 1;
    if V < 0 then
      raise EIsoFormat.Create('bitmap is not hexadecimal');
    for k := 0 to 3 do
      Bits[Nibble * 4 + k + 1] := (V and (8 shr k)) <> 0;
    Inc(Nibble);
    if (Nibble = 16) and Bits[1] then
    begin
      BitmapChars := 32;
      if Length(Data) < 4 + 32 then
        raise EIsoFormat.Create('secondary bitmap truncated');
    end;
  end;
  P := P + BitmapChars;

  for i := 2 to 128 do
  begin
    if not Bits[i] then
      Continue;
    Spec := FieldSpecs[i];
    if not Spec.Defined then
      raise EIsoFormat.CreateFmt('field %d is not supported', [i]);
    if Spec.PrefixLen > 0 then
    begin
      LenText := Copy(Data, P, Spec.PrefixLen);
      if (Length(LenText) <> Spec.PrefixLen) or not IsDigits(LenText) then
        raise EIsoFormat.CreateFmt('field %d: bad length prefix', [i]);
      Len := StrToInt(LenText);
      if Len > Spec.Length then
        raise EIsoFormat.CreateFmt('field %d: length %d exceeds max %d', [i, Len, Spec.Length]);
      Inc(P, Spec.PrefixLen);
    end
    else
      Len := Spec.Length;
    if P + Len - 1 > Length(Data) then
      raise EIsoFormat.CreateFmt('message truncated in field %d', [i]);
    Value := Copy(Data, P, Len);
    Inc(P, Len);
    if (Spec.FieldType = 'n') and (Len > 0) and not IsDigits(Value) then
      raise EIsoFormat.CreateFmt('field %d must be numeric', [i]);
    FValues[i] := Value;
    FPresent[i] := True;
  end;

  if P <= Length(Data) then
    raise EIsoFormat.CreateFmt('%d unexpected bytes after last field', [Length(Data) - P + 1]);
end;

function TIsoMessage.ToJSON: string;
var
  Obj: TJSONObject;
  i: Integer;
begin
  Obj := TJSONObject.Create;
  try
    Obj.Add('mti', MTI);
    for i := 2 to 128 do
      if FPresent[i] then
        Obj.Add(IntToStr(i), MaskedValue(i, FValues[i]));
    Result := Obj.AsJSON;
  finally
    Obj.Free;
  end;
end;

function TIsoMessage.Summary: string;
var
  i: Integer;
begin
  Result := '';
  for i := 2 to 128 do
    if FPresent[i] then
    begin
      if Result <> '' then
        Result := Result + ' ';
      Result := Result + 'f' + IntToStr(i) + '=' + Trim(MaskedValue(i, FValues[i]));
    end;
end;

end.
