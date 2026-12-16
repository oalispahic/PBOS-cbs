unit AccountNumbers;

{ Generates and validates Marex account numbers.

  Shape mirrors a real Bosnian IBAN (BA + 2 check digits + 16-digit BBAN),
  using our own bank code instead of a real CBBH-assigned one:

    BA kk 777 001 ssssssss cc

    BA   - fixed prefix
    kk   - IBAN check digits          (ISO 7064 MOD 97-10)
    777  - Marex bank code            (3 digits, fixed)
    001  - branch code                (3 digits; single-branch deployment)
    ssss - sequential account number  (8 digits, zero-padded)
    cc   - national/BBAN check digits (ISO 7064 MOD 97-10)

  Two independent check-digit layers, same as the real standard: catches a
  single mistyped or transposed digit in a destination account number
  before ValidateTransfer() ever touches the ledger. }

{$mode objfpc}{$H+}

interface

const
  MAREX_BANK_CODE: string = '777';
  MAREX_BRANCH_CODE: string = '001';

function GenerateAccountNumber(const BankCode, BranchCode: string; Sequence: Int64): string;
function ValidateAccountNumber(const AccNum: string): Boolean;

implementation

uses SysUtils;

function ZeroPad(Value: Int64; Width: Integer): string;
begin
  Result := IntToStr(Value);
  while Length(Result) < Width do
    Result := '0' + Result;
end;

// ISO 7064 MOD 97-10 remainder over a pure-digit string, no bignum needed:
// fold digit by digit, remainder stays well under Integer range.
function Mod9710(const Digits: string): Integer;
var
  i, remainder: Integer;
begin
  remainder := 0;
  for i := 1 to Length(Digits) do
    remainder := (remainder * 10 + (Ord(Digits[i]) - Ord('0'))) mod 97;
  Result := remainder;
end;

function LetterToDigits(const S: string): string;
var
  i: Integer;
  c: Char;
begin
  Result := '';
  for i := 1 to Length(S) do
  begin
    c := UpCase(S[i]);
    if c in ['A'..'Z'] then
      Result := Result + IntToStr(Ord(c) - Ord('A') + 10)
    else
      Result := Result + c;
  end;
end;

// national check covers bank(3) + branch(3) + account(8) = 14 digits
function NationalCheckDigits(const BankBranchAccount: string): string;
begin
  Result := ZeroPad(98 - Mod9710(BankBranchAccount + '00'), 2);
end;

// full IBAN check digits per ISO 13616
function IBANCheckDigits(const CountryCode, BBAN: string): string;
var
  rearranged: string;
begin
  rearranged := LetterToDigits(BBAN + CountryCode + '00');
  Result := ZeroPad(98 - Mod9710(rearranged), 2);
end;

function GenerateAccountNumber(const BankCode, BranchCode: string; Sequence: Int64): string;
var
  accountPart, bban14, nationalCheck, bban, ibanCheck: string;
begin
  accountPart := ZeroPad(Sequence, 8);
  bban14 := BankCode + BranchCode + accountPart;
  nationalCheck := NationalCheckDigits(bban14);
  bban := bban14 + nationalCheck;
  ibanCheck := IBANCheckDigits('BA', bban);
  Result := 'BA' + ibanCheck + bban;
end;

function ValidateAccountNumber(const AccNum: string): Boolean;
var
  bban, bban14, nationalCheck, ibanCheck: string;
begin
  Result := False;
  if (Length(AccNum) <> 20) or (Copy(AccNum, 1, 2) <> 'BA') then
    Exit;

  ibanCheck := Copy(AccNum, 3, 2);
  bban       := Copy(AccNum, 5, 16);
  bban14     := Copy(bban, 1, 14);
  nationalCheck := Copy(bban, 15, 2);

  if nationalCheck <> NationalCheckDigits(bban14) then Exit;
  if ibanCheck <> IBANCheckDigits('BA', bban) then Exit;

  Result := True;
end;

end.
