unit CardNumbers;

{ Card numbers (PANs), built like real ones:

    777001 nnnnnnnnn c
    ------ --------- -
    BIN     account   Luhn check digit
    (Bank Identification Number: the first 6 digits route a card to its issuer)

  The Luhn (mod 10) check digit catches any single mistyped digit and most
  swaps of two adjacent digits. Every payment card in your wallet has one. }

{$mode objfpc}{$H+}

interface

const
  MAREX_BIN = '777001';

function LuhnCheckDigit(const PartialPan: string): Char;
function LuhnValid(const Pan: string): Boolean;
function GeneratePan(const Bin: string; Sequence: Int64): string;

implementation

uses SysUtils;

function LuhnSum(const Digits: string; DoubleRightmost: Boolean): Integer;
var
  i, d: Integer;
  DoubleIt: Boolean;
begin
  Result := 0;
  DoubleIt := DoubleRightmost;
  for i := Length(Digits) downto 1 do
  begin
    d := Ord(Digits[i]) - Ord('0');
    if DoubleIt then
    begin
      d := d * 2;
      if d > 9 then
        d := d - 9;
    end;
    Result := Result + d;
    DoubleIt := not DoubleIt;
  end;
end;

function LuhnCheckDigit(const PartialPan: string): Char;
begin
  { the check digit will sit to the right, so the current rightmost digit is doubled }
  Result := Chr(Ord('0') + (10 - LuhnSum(PartialPan, True) mod 10) mod 10);
end;

function LuhnValid(const Pan: string): Boolean;
var
  i: Integer;
begin
  Result := Length(Pan) >= 12;
  for i := 1 to Length(Pan) do
    if not (Pan[i] in ['0'..'9']) then
      Exit(False);
  Result := Result and (LuhnSum(Pan, False) mod 10 = 0);
end;

function GeneratePan(const Bin: string; Sequence: Int64): string;
var
  Body: string;
begin
  Body := IntToStr(Sequence);
  while Length(Bin) + Length(Body) < 15 do
    Body := '0' + Body;
  Body := Bin + Body;
  Result := Body + LuhnCheckDigit(Body);
end;

end.
