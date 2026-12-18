program unittests;

{ Database-free unit tests for the pure parts of the CBS.
  Run with:  make test   (exit code 1 if anything fails) }

{$mode objfpc}{$H+}

uses SysUtils, IsoSpec, Iso8583, CbsErrors, AccountNumbers, CardNumbers, KvData, TagNames;

var
  Passed: Integer = 0;
  Failed: Integer = 0;

procedure Check(Condition: Boolean; const Name: string);
begin
  if Condition then
  begin
    Inc(Passed);
    WriteLn('  ok    ', Name);
  end
  else
  begin
    Inc(Failed);
    WriteLn('  FAIL  ', Name);
  end;
end;

procedure TestAccountNumbers;
var
  Acc, Broken, Swapped: string;
begin
  WriteLn('Account numbers (IBAN-shaped, MOD 97-10)');
  Acc := GenerateAccountNumber(MAREX_BANK_CODE, MAREX_BRANCH_CODE, 1);
  Check(Length(Acc) = 20, 'length is 20: ' + Acc);
  Check(Copy(Acc, 1, 2) = 'BA', 'starts with BA');
  Check(Copy(Acc, 5, 6) = '777001', 'bank and branch code in BBAN');
  Check(ValidateAccountNumber(Acc), 'generated number validates');
  Broken := Acc;
  if Broken[12] = '9' then Broken[12] := '0' else Broken[12] := Succ(Broken[12]);
  Check(not ValidateAccountNumber(Broken), 'single mistyped digit is caught');
  Swapped := Acc;
  Swapped[13] := Acc[14];
  Swapped[14] := Acc[13];
  Check((Acc[13] = Acc[14]) or not ValidateAccountNumber(Swapped), 'adjacent transposition is caught');
end;

procedure TestCards;
var
  Pan: string;
begin
  WriteLn('Card numbers (Luhn)');
  Check(LuhnValid('4111111111111111'), 'well-known test PAN 4111 1111 1111 1111 is Luhn-valid');
  Check(not LuhnValid('4111111111111112'), 'wrong check digit is rejected');
  Pan := GeneratePan(MAREX_BIN, 42);
  Check(Length(Pan) = 16, 'generated PAN has 16 digits: ' + Pan);
  Check(Copy(Pan, 1, 6) = MAREX_BIN, 'PAN starts with the MAREX BIN');
  Check(LuhnValid(Pan), 'generated PAN is Luhn-valid');
  Check(MaskPan(Pan) = Copy(Pan, 1, 6) + '******' + Copy(Pan, 13, 4), 'masking keeps first 6 and last 4');
end;

procedure TestIso;
var
  M, U: TIsoMessage;
  WireData, Raised: string;
begin
  WriteLn('ISO 8583 codec');
  M := TIsoMessage.Create;
  U := TIsoMessage.Create;
  try
    M.MTI := '0800';
    M.SetField(7, '1216224420');
    M.SetField(11, '42');
    M.SetField(70, '301');
    WireData := M.Pack;
    Check(Copy(WireData, 5, 32) = '82200000000000000400000000000000',
      'classic 0800 bitmap: primary 8220.., secondary 0400..');
    Check(Copy(WireData, 37, MaxInt) = '1216224420000042301', 'STAN zero-padded, fields in order');

    U.Unpack(WireData);
    Check((U.MTI = '0800') and (U.F(11) = '000042') and (U.F(70) = '301'), 'unpack round-trips');
    Check(U.ResponseMTI = '0810', 'response MTI of 0800 is 0810');

    M.MTI := '0200';
    M.ClearField(70);
    M.SetField(2, '7770010000000425');
    M.SetField(41, 'POS003');
    M.SetField(102, 'BA391290079401028494');
    WireData := M.Pack;
    U.Unpack(WireData);
    Check(U.Raw(41) = 'POS003  ', 'fixed ans field right-padded with spaces');
    Check(U.F(2) = '7770010000000425', 'LLVAR PAN round-trips');
    Check(U.F(102) = 'BA391290079401028494', 'field 102 (secondary bitmap) round-trips');
    Check((Pos('777001******0425', U.ToJSON) > 0) and (Pos('7770010000000425', U.ToJSON) = 0), 'JSON view masks the PAN');

    Raised := '';
    try
      U.Unpack(WireData + 'X');
    except
      on E: EIsoFormat do Raised := E.Message;
    end;
    Check(Raised <> '', 'trailing bytes are rejected (' + Raised + ')');

    Raised := '';
    try
      M.SetField(4, '12.50');
      M.Pack;
    except
      on E: EIsoFormat do Raised := E.Message;
    end;
    Check(Raised <> '', 'non-numeric amount is rejected (' + Raised + ')');
  finally
    M.Free;
    U.Free;
  end;
end;

procedure TestKv;
begin
  WriteLn('Field 48 key/value data');
  Check(KvGet('FIRST=OMAR;LAST=ALISPAHIC', 'LAST') = 'ALISPAHIC', 'reads a key');
  Check(KvGet('FIRST=OMAR', 'UID') = '', 'missing key is empty');
  Check(KvGet('uid=04a1b2c3', 'UID') = '04a1b2c3', 'keys are case-insensitive');
end;

procedure TestTags;
begin
  Check(NormaliseTag('  @Omar.K ') = 'omar.k', 'tag: @ and case are dropped');
  Check(TagProblem('omar') = '', 'tag: omar is fine');
  Check(TagProblem('adnan.k_99') = '', 'tag: dots, underscores and digits are fine');
  Check(TagProblem('om') = 'FORMAT', 'tag: 2 characters is too short');
  Check(TagProblem('abcdefghijklmnopqrstu') = 'FORMAT', 'tag: 21 characters is too long');
  Check(TagProblem('.omar') = 'FORMAT', 'tag: cannot start with a dot');
  Check(TagProblem('omar_') = 'FORMAT', 'tag: cannot end with an underscore');
  Check(TagProblem('om..ar') = 'FORMAT', 'tag: no two dots in a row');
  Check(TagProblem('om ar') = 'FORMAT', 'tag: no spaces');
  Check(TagProblem('omár') = 'FORMAT', 'tag: ASCII only');
  Check(TagProblem('Omar') = 'FORMAT', 'tag: must be normalised first');
  Check(TagProblem('bank') = 'RESERVED', 'tag: bank is reserved');
  Check(TagProblem('admin') = 'RESERVED', 'tag: admin is reserved');
end;

procedure TestSecretMasking;
begin
  WriteLn('Secrets never reach a log');
  Check(MaskedValue(48, 'OPR=OMAR;PWD=hunter22;SES=0123abcd') = 'OPR=OMAR;PWD=****;SES=****',
    'field 48 password and session token are masked');
  Check(MaskedValue(48, 'FIRST=OMAR;LAST=X') = 'FIRST=OMAR;LAST=X', 'other field 48 data is untouched');
  Check(MaskedValue(2, '7770010000000010') = '777001******0010', 'PAN is masked');
end;

begin
  if ParamCount < 1 then
  begin
    WriteLn('usage: unittests <path to spec/iso8583/fields.json>');
    Halt(2);
  end;
  LoadIsoSpec(ParamStr(1));
  TestAccountNumbers;
  TestCards;
  TestIso;
  TestKv;
  TestTags;
  TestSecretMasking;
  WriteLn;
  WriteLn(Format('%d passed, %d failed', [Passed, Failed]));
  if Failed > 0 then
    Halt(1);
end.
