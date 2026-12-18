unit AdminOps;

{ Administrative (0600) messages: static-data maintenance done by the bank's
  back-office. Only BACKOFFICE-class terminals may send them.

    910000  create customer     48: FIRST=..;LAST=..[;BRANCH=001]   -> 48: CIF=..
    920000  open account        48: CIF=..[;TITLE=..]               -> 102: account number
    930000  issue card          102: account; 48: [UID=..;NAME=..]  -> 2: PAN, 48: EXPIRY=YYMM
    940000  change card status  2: PAN or 48 UID; 48: STATUS=..;REASON=..
    950000  register terminal   41: new TID; 48: CLASS=POS;MERCHANT=..;MERCHANT_NAME=..;
                                    SETTLEMENT=<account>;OFFLINE_LIMIT=<minor units>
    960000  run reconciliation                                       -> 48: STATUS=..;BREAKS=..
    970000  payment tag (@omar)        48: CIF=..;ACTION=SET|RELEASE;ALIAS=..  (transactions/paytags.pas)
    9x0000  installation, operators and system control: see system/sysops.pas

  The terminal that sends a 0600 is the back-office (field 41 = BACKOFF1)
  or the operator console (CONSOLE1); for 950000 the TID being registered
  goes in field 48 as TID=. Bank code, branch, card BIN, card validity and
  the default offline limit come from bank_parameters (SysState.Ctx). }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, Iso8583;

procedure HandleAdmin(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);

implementation

uses sqldb, CbsErrors, KvData, Authorize, AccountNumbers, CardNumbers, Recon, Posting, SysState, SysOps, PayTags;

function Required48(Req: TIsoMessage; const Key: string; MaxLen: Integer): string;
begin
  Result := KvGet(Req.F(48), Key);
  if Result = '' then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'field 48 must contain ' + Key + '=');
  if Length(Result) > MaxLen then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, Format('%s is longer than %d characters', [Key, MaxLen]));
end;

procedure CreateCustomer(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings; const BranchCode: string);
var
  First, Last, Branch, Cif: string;
begin
  First := UpperCase(Required48(Req, 'FIRST', 50));
  Last := UpperCase(Required48(Req, 'LAST', 50));
  Branch := KvGet(Req.F(48), 'BRANCH');
  if Branch = '' then
    Branch := BranchCode;
  Db.StartTx;
  if Db.ScalarInt('SELECT count(*) FROM branches WHERE branch_code = :p1 AND status = ''OPEN''', [Branch], 0) = 0 then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'branch ' + Branch + ' does not exist or is closed');
  Cif := Db.ScalarStr(
    'INSERT INTO customers (cif, branch_code, first_name, last_name) ' +
    'VALUES (lpad(nextval(''cif_seq'')::text, 8, ''0''), :p1, :p2, :p3) RETURNING cif',
    [Branch, First, Last], '');
  Db.Commit;
  Trace.Add(Format('CUSTOMER created CIF %s %s %s at branch %s', [Cif, First, Last, Branch]));
  Resp.SetField(48, 'CIF=' + Cif);
end;

procedure OpenAccount(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings; const BankCode, BranchCode: string);
var
  Cif, Title, CustomerStatus, AccountNumber: string;
  CustomerId, Seq, AccountId: Int64;
  Q: TSQLQuery;
begin
  Cif := Required48(Req, 'CIF', 8);
  Title := UpperCase(KvGet(Req.F(48), 'TITLE'));
  Db.StartTx;
  Q := Db.Open('SELECT customer_id, status, first_name || '' '' || last_name FROM customers WHERE cif = :p1',
    [Format('%.8d', [StrToInt64Def(Cif, 0)])]);
  try
    if Q.EOF then
      raise EDecline.CreateCode(RC_INVALID_TXN, 'no customer with CIF ' + Cif);
    CustomerId := Q.Fields[0].AsLargeInt;
    CustomerStatus := Q.Fields[1].AsString;
    if Title = '' then
      Title := 'CURRENT ACCOUNT ' + Q.Fields[2].AsString;
  finally
    Q.Free;
  end;
  if CustomerStatus <> 'ACTIVE' then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'customer ' + Cif + ' is ' + CustomerStatus);
  Seq := Db.ScalarInt('SELECT nextval(''account_seq'')', [], 0);
  AccountNumber := GenerateAccountNumber(BankCode, BranchCode, Seq);
  AccountId := Db.ScalarInt(
    'INSERT INTO accounts (account_number, account_class, customer_id, branch_code, title) ' +
    'VALUES (:p1, ''CUSTOMER'', :p2, :p3, :p4) RETURNING account_id',
    [AccountNumber, CustomerId, BranchCode, Copy(Title, 1, 80)], 0);
  Db.Exec('INSERT INTO account_balances (account_id, posted_balance) VALUES (:p1, 0)', [AccountId]);
  Db.Commit;
  Trace.Add(Format('ACCOUNT opened %s for CIF %s (check digits valid: %s)',
    [AccountNumber, Cif, BoolToStr(ValidateAccountNumber(AccountNumber), 'yes', 'NO')]));
  Resp.SetField(102, AccountNumber);
end;

procedure IssueCard(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Account: TAccountInfo;
  Uid, Name, Pan, Expiry: string;
  Seq: Int64;
begin
  Uid := UpperCase(KvGet(Req.F(48), 'UID'));
  Name := UpperCase(KvGet(Req.F(48), 'NAME'));
  Db.StartTx;
  Account := LoadAccountByNumber(Db, Req.F(102));
  RequireAccountUsable(Account, 'card');
  if Account.AccountClass <> 'CUSTOMER' then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'cards can only be issued on customer accounts');
  if Name = '' then
    Name := Db.ScalarStr('SELECT c.first_name || '' '' || c.last_name FROM accounts a ' +
                         'JOIN customers c ON c.customer_id = a.customer_id WHERE a.account_id = :p1',
                         [Account.AccountId], 'CARDHOLDER');
  if (Uid <> '') and (Db.ScalarInt('SELECT count(*) FROM cards WHERE uid = :p1', [Uid], 0) > 0) then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'RFID UID ' + Uid + ' is already assigned to a card');
  Seq := Db.ScalarInt('SELECT nextval(''card_seq'')', [], 0);
  Pan := GeneratePan(Ctx.Params.CardBin, Seq);
  Expiry := FormatDateTime('yymm', IncMonth(Now, Ctx.Params.CardValidityMonths));
  Db.Exec('INSERT INTO cards (pan, uid, account_id, cardholder_name, expiry) ' +
          'VALUES (:p1, NULLIF(:p2, ''''), :p3, :p4, :p5)',
          [Pan, Uid, Account.AccountId, Copy(Name, 1, 26), Expiry]);
  Db.Commit;
  Trace.Add(Format('CARD issued %s exp %s on %s uid=%s (Luhn valid: %s)',
    [MaskPan(Pan), Expiry, Account.AccountNumber, Uid, BoolToStr(LuhnValid(Pan), 'yes', 'NO')]));
  Resp.SetField(2, Pan);
  Resp.SetField(48, 'EXPIRY=' + Expiry);
end;

const
  CUSTOMER_FREEZE = 'FROZEN BY CUSTOMER';

procedure ChangeCardStatus(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Card: TCardInfo;
  NewStatus, Reason: string;
begin
  NewStatus := UpperCase(Required48(Req, 'STATUS', 12));
  Reason := KvGet(Req.F(48), 'REASON');
  if (NewStatus <> 'ACTIVE') and (NewStatus <> 'BLOCKED') and (NewStatus <> 'LOST') and
     (NewStatus <> 'STOLEN') and (NewStatus <> 'CLOSED') then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'STATUS must be ACTIVE, BLOCKED, LOST, STOLEN or CLOSED');
  Db.StartTx;
  if Req.Has(2) then
    Card := LoadCardByPan(Db, Req.F(2))
  else
    Card := LoadCardByUid(Db, KvGet(Req.F(48), 'UID'));
  if not Card.Found then
    raise EDecline.CreateCode(RC_NO_SUCH_CARD, 'no such card');
  { The customer app: own cards only. A customer may freeze (BLOCKED) and
    unfreeze their own freeze, and cancel for good (LOST, STOLEN, CLOSED);
    a block the bank put on the card can only be lifted by the bank. }
  if Ctx.CustomerCif <> '' then
  begin
    if Db.ScalarInt('SELECT count(*) FROM cards k JOIN accounts a ON a.account_id = k.account_id ' +
                    '  JOIN customers c ON c.customer_id = a.customer_id WHERE k.card_id = :p1 AND c.cif = :p2',
                    [Card.CardId, Ctx.CustomerCif], 0) = 0 then
      raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'card does not belong to customer ' + Ctx.CustomerCif);
    if NewStatus = 'BLOCKED' then
      Reason := CUSTOMER_FREEZE
    else if NewStatus = 'ACTIVE' then
    begin
      if (Card.Status = 'BLOCKED') and
         (Db.ScalarStr('SELECT COALESCE(status_reason, '''') FROM cards WHERE card_id = :p1', [Card.CardId], '') <> CUSTOMER_FREEZE) then
        raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'the bank blocked this card: only the bank can unblock it');
    end
    else if Reason = '' then
      Reason := 'CANCELLED BY CUSTOMER';
    Trace.Add('CUSTOMER ' + Ctx.CustomerCif + ' owns the card');
  end;
  { A lost, stolen or closed card is dead for good: the customer gets a new
    card with a new PAN. Only a temporary BLOCK can be lifted. }
  if (NewStatus = 'ACTIVE') and (Card.Status <> 'BLOCKED') and (Card.Status <> 'ACTIVE') then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_CH,
      'a ' + Card.Status + ' card cannot be reactivated; issue a new card');
  Db.Exec('UPDATE cards SET status = :p1, status_reason = NULLIF(:p2, ''''), status_changed_at = now() ' +
          ' WHERE card_id = :p3', [NewStatus, Copy(Reason, 1, 100), Card.CardId]);
  Db.Commit;
  Trace.Add(Format('CARD %s %s -> %s %s', [MaskPan(Card.Pan), Card.Status, NewStatus, Reason]));
  Resp.SetField(48, 'STATUS=' + NewStatus);
end;

procedure RegisterTerminal(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings; const BranchCode: string);
var
  Tid, TermClass, MerchantId, MerchantName, Description: string;
  OfflineLimit: Int64;
  Account: TAccountInfo;
begin
  Tid := UpperCase(Required48(Req, 'TID', 8));
  TermClass := UpperCase(KvGet(Req.F(48), 'CLASS'));
  if TermClass = '' then
    TermClass := 'POS';
  MerchantId := UpperCase(KvGet(Req.F(48), 'MERCHANT'));
  Description := KvGet(Req.F(48), 'DESC');
  OfflineLimit := StrToInt64Def(KvGet(Req.F(48), 'OFFLINE_LIMIT'), Ctx.Params.DefaultOfflineLimit);
  Db.StartTx;
  if Db.ScalarInt('SELECT count(*) FROM terminals WHERE terminal_id = :p1', [Tid], 0) > 0 then
    raise EDecline.CreateCode(RC_INVALID_TXN, 'terminal ' + Tid + ' already exists');
  if TermClass = 'POS' then
  begin
    if MerchantId = '' then
      raise EDecline.CreateCode(RC_FORMAT_ERROR, 'POS terminals need MERCHANT=');
    if Db.ScalarInt('SELECT count(*) FROM merchants WHERE merchant_id = :p1', [MerchantId], 0) = 0 then
    begin
      MerchantName := UpperCase(Required48(Req, 'MERCHANT_NAME', 40));
      Account := LoadAccountByNumber(Db, Required48(Req, 'SETTLEMENT', 34));
      RequireAccountUsable(Account, 'settlement');
      Db.Exec('INSERT INTO merchants (merchant_id, name, settlement_account_id) VALUES (:p1, :p2, :p3)',
        [MerchantId, MerchantName, Account.AccountId]);
      Trace.Add(Format('MERCHANT %s "%s" created, settles to %s', [MerchantId, MerchantName, Account.AccountNumber]));
    end;
  end;
  Db.Exec('INSERT INTO terminals (terminal_id, terminal_class, merchant_id, branch_code, description, offline_limit) ' +
          'VALUES (:p1, :p2, NULLIF(:p3, ''''), :p4, NULLIF(:p5, ''''), :p6)',
          [Tid, TermClass, MerchantId, BranchCode, Copy(Description, 1, 60), OfflineLimit]);
  Db.Commit;
  Trace.Add(Format('TERMINAL %s registered class=%s merchant=%s offline_limit=%s',
    [Tid, TermClass, MerchantId, FormatMoney(OfflineLimit)]));
  Resp.SetField(48, 'TID=' + Tid);
end;

procedure Reconcile(Db: TDb; Resp: TIsoMessage; Trace: TStrings);
var
  R: TReconResult;
  Status: string;
begin
  Db.StartTx;
  R := RunReconciliation(Db, Trace);
  Db.Rollback;
  if (R.Breaks = 0) and (R.LedgerTotal = 0) then
    Status := 'OK'
  else
    Status := 'BREAK';
  Resp.SetField(48, Format('STATUS=%s;ACCOUNTS=%d;ENTRIES=%d;BREAKS=%d;LEDGER_TOTAL=%d',
    [Status, R.Accounts, R.Entries, R.Breaks, R.LedgerTotal]));
end;

procedure HandleAdmin(Db: TDb; Req, Resp: TIsoMessage; Trace: TStrings);
var
  Term: TTerminalInfo;
  ProcCode, BankCode, BranchCode: string;
begin
  BankCode := Ctx.Params.BankCode;
  BranchCode := Ctx.Params.BranchCode;
  ProcCode := Req.F(3);
  Db.StartTx;
  Term := LoadTerminal(Db, Req.F(41));
  Db.Rollback;
  RequireTerminalAllowed(Term, ProcCode);
  Trace.Add(Format('ADMIN %s %s from %s', [ProcCode, ActionName('0600', ProcCode), Term.TerminalId]));
  if IsSystemCode(ProcCode) then
    HandleSystemAdmin(Db, Req, Resp, Trace)
  else
  case ProcCode of
    '910000': CreateCustomer(Db, Req, Resp, Trace, BranchCode);
    '920000': OpenAccount(Db, Req, Resp, Trace, BankCode, BranchCode);
    '930000': IssueCard(Db, Req, Resp, Trace);
    '940000': ChangeCardStatus(Db, Req, Resp, Trace);
    '950000': RegisterTerminal(Db, Req, Resp, Trace, BranchCode);
    '960000': Reconcile(Db, Resp, Trace);
    '970000': MaintainTag(Db, Req, Resp, Trace);
  else
    raise EDecline.CreateCode(RC_INVALID_TXN, 'unknown administrative code ' + ProcCode);
  end;
  Resp.SetField(39, RC_APPROVED);
end;

end.
