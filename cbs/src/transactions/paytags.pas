unit PayTags;

{ The payment tag directory (@omar -> an account), kept by the core.

    0600 / 970000  payment tag maintenance
      48: [CIF=..;]ACTION=SET;ALIAS=omar[;ACCOUNT=<account>]
          ACTION=RELEASE
      -> 48: ALIAS=..;ACCOUNT=..[;PREVIOUS=..]
      on a decline, 48 says why: REASON=FORMAT|RESERVED|TAKEN|QUARANTINED|
          NO_ACCOUNT|NONE

  Staff channels (back-office, console) name the customer with CIF=; the
  customer channel always acts for the customer the core already knows
  from field 48 CIF= (SysState.Ctx.CustomerCif), so a customer can only
  ever change their own tag.

  A tag points at one of the customer's accounts: the one given, or else
  their oldest active one. A customer has at most one tag; choosing a new
  one releases the old. A released tag cannot be taken by anybody else for
  QUARANTINE_DAYS, so a payment meant for its old owner cannot reach a
  newcomer who grabbed it.

  ResolveTag is used by the transfer (0200 / 400000 with 48 TO_ALIAS=). }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, Iso8583;

const
  QUARANTINE_DAYS = 90;

procedure MaintainTag(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);

{ The account a tag pays into; raises 52 when nobody active has the tag.
  The caller must have a transaction open. }
function ResolveTag(Db: TDb; const Tag: string; Trace: TStrings): Int64;

implementation

uses sqldb, CbsErrors, KvData, Authorize, SysState, TagNames;

procedure Refuse(Resp: TIsoMessage; const Code, Reason, Text: string);
begin
  Resp.SetField(48, 'REASON=' + Reason);
  raise EDecline.CreateCode(Code, Text);
end;

function ResolveTag(Db: TDb; const Tag: string; Trace: TStrings): Int64;
var
  Q: TSQLQuery;
begin
  Result := 0;
  Q := Db.Open(
    'SELECT pa.account_id, a.account_number, c.cif ' +
    '  FROM payment_aliases pa JOIN customers c ON c.customer_id = pa.customer_id ' +
    '  JOIN accounts a ON a.account_id = pa.account_id ' +
    ' WHERE pa.alias = :p1 AND pa.status = ''ACTIVE'' AND c.status = ''ACTIVE''', [Tag]);
  try
    if Q.EOF then
      raise EDecline.CreateCode(RC_NO_SUCH_ACCOUNT, 'nobody has the payment tag @' + Tag);
    Result := Q.Fields[0].AsLargeInt;
    Trace.Add(Format('TAG @%s -> %s (CIF %s)', [Tag, Q.Fields[1].AsString, Q.Fields[2].AsString]));
  finally
    Q.Free;
  end;
end;

procedure MaintainTag(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Cif, Action, Tag, Who, Current, Problem: string;
  CustomerId, OwnerId: Int64;
  Account: TAccountInfo;
  Q: TSQLQuery;
begin
  if Ctx.CustomerCif <> '' then
    Cif := Ctx.CustomerCif
  else
  begin
    if KvGet(Req.F(48), 'CIF') = '' then
      raise EDecline.CreateCode(RC_FORMAT_ERROR, 'field 48 must contain CIF=');
    Cif := Format('%.8d', [StrToInt64Def(KvGet(Req.F(48), 'CIF'), 0)]);
  end;
  Action := UpperCase(KvGet(Req.F(48), 'ACTION'));
  if Action = '' then
    Action := 'SET';
  if Ctx.OperatorId <> '' then
    Who := Ctx.OperatorId
  else if Ctx.CustomerCif <> '' then
    Who := 'CUSTOMER'
  else
    Who := Req.F(41);

  Db.StartTx;
  CustomerId := 0;
  Q := Db.Open('SELECT customer_id, status FROM customers WHERE cif = :p1', [Cif]);
  try
    if Q.EOF then
      raise EDecline.CreateCode(RC_INVALID_TXN, 'no customer with CIF ' + Cif);
    CustomerId := Q.Fields[0].AsLargeInt;
    if Q.Fields[1].AsString <> 'ACTIVE' then
      raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'customer ' + Cif + ' is ' + Q.Fields[1].AsString);
  finally
    Q.Free;
  end;
  Current := Db.ScalarStr('SELECT alias FROM payment_aliases WHERE customer_id = :p1 AND status = ''ACTIVE''',
    [CustomerId], '');

  if Action = 'RELEASE' then
  begin
    if Current = '' then
      Refuse(Resp, RC_INVALID_TXN, 'NONE', 'customer ' + Cif + ' has no payment tag');
    Db.Exec('UPDATE payment_aliases SET status = ''RELEASED'', released_at = now(), released_by = :p1 ' +
            ' WHERE customer_id = :p2 AND status = ''ACTIVE''', [Who, CustomerId]);
    Db.Commit;
    Trace.Add(Format('TAG @%s released by %s (CIF %s); nobody else can take it for %d days',
      [Current, Who, Cif, QUARANTINE_DAYS]));
    Resp.SetField(48, 'ACTION=RELEASE;ALIAS=' + Current);
    Exit;
  end;
  if Action <> 'SET' then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'ACTION must be SET or RELEASE');

  Tag := NormaliseTag(KvGet(Req.F(48), 'ALIAS'));
  Problem := TagProblem(Tag);
  if Problem = 'RESERVED' then
    Refuse(Resp, RC_INVALID_TXN, Problem, '@' + Tag + ' is reserved');
  if Problem <> '' then
    Refuse(Resp, RC_FORMAT_ERROR, Problem,
      '"' + Tag + '" is not a valid tag: 3-20 of a-z 0-9 . _, starting and ending with a letter or digit');

  { which account the tag pays into }
  if KvGet(Req.F(48), 'ACCOUNT') <> '' then
  begin
    Account := LoadAccountByNumber(Db, KvGet(Req.F(48), 'ACCOUNT'));
    RequireAccountUsable(Account, 'tag');
    if Db.ScalarInt('SELECT count(*) FROM accounts WHERE account_id = :p1 AND customer_id = :p2 AND ' +
                    'account_class = ''CUSTOMER''', [Account.AccountId, CustomerId], 0) = 0 then
      raise EDecline.CreateCode(RC_NOT_PERMITTED_CH,
        Format('account %s does not belong to customer %s', [Account.AccountNumber, Cif]));
  end
  else
  begin
    Account := LoadAccountById(Db, Db.ScalarInt(
      'SELECT account_id FROM accounts WHERE customer_id = :p1 AND account_class = ''CUSTOMER'' AND ' +
      ' status = ''ACTIVE'' ORDER BY opened_at, account_id LIMIT 1', [CustomerId], 0));
    if not Account.Found then
      Refuse(Resp, RC_NO_SUCH_ACCOUNT, 'NO_ACCOUNT', 'customer ' + Cif + ' has no active account for a tag');
  end;

  OwnerId := Db.ScalarInt('SELECT customer_id FROM payment_aliases WHERE alias = :p1 AND status = ''ACTIVE''',
    [Tag], 0);
  if (OwnerId <> 0) and (OwnerId <> CustomerId) then
    Refuse(Resp, RC_INVALID_TXN, 'TAKEN', '@' + Tag + ' belongs to someone else');
  if Db.ScalarInt('SELECT count(*) FROM payment_aliases WHERE alias = :p1 AND status = ''RELEASED'' ' +
                  '   AND customer_id <> :p2 AND released_at > now() - make_interval(days => CAST(:p3 AS int))',
                  [Tag, CustomerId, QUARANTINE_DAYS], 0) > 0 then
    Refuse(Resp, RC_INVALID_TXN, 'QUARANTINED',
      Format('@%s was released less than %d days ago and cannot go to someone else yet', [Tag, QUARANTINE_DAYS]));

  if OwnerId = CustomerId then
  begin
    { same tag: only the account it pays into can change }
    Db.Exec('UPDATE payment_aliases SET account_id = :p1 WHERE alias = :p2 AND status = ''ACTIVE''',
      [Account.AccountId, Tag]);
    Trace.Add(Format('TAG @%s (CIF %s) now pays into %s', [Tag, Cif, Account.AccountNumber]));
  end
  else
  begin
    if Current <> '' then
    begin
      Db.Exec('UPDATE payment_aliases SET status = ''RELEASED'', released_at = now(), released_by = :p1 ' +
              ' WHERE customer_id = :p2 AND status = ''ACTIVE''', [Who, CustomerId]);
      Trace.Add(Format('TAG @%s released (replaced)', [Current]));
    end;
    Db.Exec('INSERT INTO payment_aliases (alias, customer_id, account_id, created_by) VALUES (:p1, :p2, :p3, :p4)',
      [Tag, CustomerId, Account.AccountId, Who]);
    Trace.Add(Format('TAG @%s set for CIF %s by %s, pays into %s', [Tag, Cif, Who, Account.AccountNumber]));
  end;
  Db.Commit;
  if (Current <> '') and (Current <> Tag) then
    Resp.SetField(48, Format('ALIAS=%s;ACCOUNT=%s;PREVIOUS=%s', [Tag, Account.AccountNumber, Current]))
  else
    Resp.SetField(48, Format('ALIAS=%s;ACCOUNT=%s', [Tag, Account.AccountNumber]));
end;

end.
