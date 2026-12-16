unit IsoSpec;

{ Loads the ISO 8583 field definitions from spec/iso8583/fields.json.

  The same JSON file is read by the JavaScript codec used by the gateway and
  the back-office, so the dialect is defined once for every component. }

{$mode objfpc}{$H+}

interface

type
  TFieldSpec = record
    Defined: Boolean;
    Name: string;
    FieldType: string;   { n = numeric, an = alphanumeric, ans = + special }
    Length: Integer;     { exact length, or maximum length when PrefixLen > 0 }
    PrefixLen: Integer;  { 0 = fixed, 2 = LLVAR, 3 = LLLVAR }
    Sensitive: Boolean;  { masked in logs and the journal }
  end;

var
  FieldSpecs: array[1..128] of TFieldSpec;

procedure LoadIsoSpec(const FileName: string);
function DefinedFieldCount: Integer;

implementation

uses SysUtils, Classes, fpjson, jsonparser;

procedure LoadIsoSpec(const FileName: string);
var
  Lines: TStringList;
  Root: TJSONData;
  Fields, Def: TJSONObject;
  i, n: Integer;
  Prefix: string;
begin
  for i := 1 to 128 do
    FieldSpecs[i].Defined := False;

  Lines := TStringList.Create;
  try
    Lines.LoadFromFile(FileName);
    Root := GetJSON(Lines.Text);
  finally
    Lines.Free;
  end;

  try
    Fields := (Root as TJSONObject).Objects['fields'];
    for i := 0 to Fields.Count - 1 do
    begin
      n := StrToInt(Fields.Names[i]);
      if (n < 2) or (n > 128) then
        raise Exception.CreateFmt('spec: field number %d out of range', [n]);
      Def := Fields.Items[i] as TJSONObject;
      FieldSpecs[n].Defined   := True;
      FieldSpecs[n].Name      := Def.Get('name', '');
      FieldSpecs[n].FieldType := Def.Get('type', 'ans');
      FieldSpecs[n].Length    := Def.Get('length', 0);
      FieldSpecs[n].Sensitive := Def.Get('sensitive', False);
      Prefix := Def.Get('prefix', '');
      if Prefix = 'LL' then
        FieldSpecs[n].PrefixLen := 2
      else if Prefix = 'LLL' then
        FieldSpecs[n].PrefixLen := 3
      else
        FieldSpecs[n].PrefixLen := 0;
    end;
  finally
    Root.Free;
  end;
end;

function DefinedFieldCount: Integer;
var
  i: Integer;
begin
  Result := 0;
  for i := 1 to 128 do
    if FieldSpecs[i].Defined then
      Inc(Result);
end;

end.
