unit KvData;

{ Field 48 ("additional data, private") carries KEY=VALUE pairs separated by
  semicolons, e.g.  FIRST=OMAR;LAST=ALISPAHIC  -- a private convention, as
  every real network defines its own field 48 sub-elements. }

{$mode objfpc}{$H+}

interface

function KvGet(const Data, Key: string): string;
function KvPair(const Key, Value: string): string;

implementation

uses SysUtils;

function KvGet(const Data, Key: string): string;
var
  Rest, Item: string;
  P: Integer;
begin
  Result := '';
  Rest := Data;
  while Rest <> '' do
  begin
    P := Pos(';', Rest);
    if P = 0 then
    begin
      Item := Rest;
      Rest := '';
    end
    else
    begin
      Item := Copy(Rest, 1, P - 1);
      Rest := Copy(Rest, P + 1, MaxInt);
    end;
    P := Pos('=', Item);
    if (P > 0) and SameText(Trim(Copy(Item, 1, P - 1)), Key) then
      Exit(Trim(Copy(Item, P + 1, MaxInt)));
  end;
end;

function KvPair(const Key, Value: string): string;
begin
  Result := Key + '=' + Value;
end;

end.
