unit TagNames;

{ Payment tags (@omar): what a valid tag looks like. Pure functions, no
  database, so the unit tests can cover them.

    3 to 20 characters: a-z, 0-9, dot and underscore
    starts and ends with a letter or digit, no two dots/underscores in a row
    case does not matter ("@Omar" is "omar"), the leading @ is optional
    a few words are reserved so nobody can pose as the bank

  The database has the same rule as a CHECK constraint, as a last line of
  defence; this unit is where the core explains what is wrong. }

{$mode objfpc}{$H+}

interface

{ '  @Omar.K ' -> 'omar.k' }
function NormaliseTag(const S: string): string;

{ '' when the tag is fine, otherwise FORMAT or RESERVED. }
function TagProblem(const Tag: string): string;

implementation

uses SysUtils;

const
  Reserved: array[0..21] of string = (
    'admin', 'administrator', 'bank', 'marex', 'pbos', 'support', 'help', 'helpdesk', 'system', 'root',
    'operator', 'teller', 'security', 'official', 'staff', 'service', 'info', 'fraud', 'billing',
    'payments', 'ceo', 'manager');

function NormaliseTag(const S: string): string;
begin
  Result := LowerCase(Trim(S));
  if (Result <> '') and (Result[1] = '@') then
    Result := Trim(Copy(Result, 2, MaxInt));
end;

function TagProblem(const Tag: string): string;
var
  i: Integer;
  C, Prev: Char;
begin
  Result := 'FORMAT';
  if (Length(Tag) < 3) or (Length(Tag) > 20) then
    Exit;
  if not (Tag[1] in ['a'..'z', '0'..'9']) or not (Tag[Length(Tag)] in ['a'..'z', '0'..'9']) then
    Exit;
  Prev := 'a';
  for i := 1 to Length(Tag) do
  begin
    C := Tag[i];
    if not (C in ['a'..'z', '0'..'9', '.', '_']) then
      Exit;
    if (C in ['.', '_']) and (Prev in ['.', '_']) then
      Exit;
    Prev := C;
  end;
  for i := Low(Reserved) to High(Reserved) do
    if Tag = Reserved[i] then
      Exit('RESERVED');
  Result := '';
end;

end.
