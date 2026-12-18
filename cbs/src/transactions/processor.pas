unit Processor;

{ The transaction processor: takes one ISO 8583 request, returns one response.

  Life of a financial request (0200):

    RECEIVED   -> format check, idempotency check (seen this RRN before?)
    VALIDATING -> terminal, card and account checks          (Authorize)
    AUTHORIZED -> balance rows locked, funds checked          (Posting)
    POSTED     -> ledger legs written, COMMIT
      or
    REJECTED   -> rolled back, a REJECTED record is written with the reason

  Before any of that, every request passes the gates (CheckGates):
    - a NEW (not yet installed) bank answers only installation and status
    - an operator session in field 48 (SES=) is verified, and the
      operator's role must allow the request; the console channel
      (CONSOLE class) cannot send anything without one
    - when an ADMIN has stopped authorizations, money-moving requests are
      answered 91 (reversals still go through: they give money back)
  and afterwards administrative and operator requests are written to the
  audit log.

  Every step is appended to a processing trace, which is stored next to the
  response in message_log, so the monitor can show exactly what the CBS did.

  The processor is NOT thread-safe on purpose: the server runs exactly one
  request at a time through it (see network/server.pas). }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, DbConn, Iso8583, Posting, Authorize, CbsErrors;

type
  TProcessor = class
  private
    FDb: TDb;
    FPosting: TPostingEngine;
    FTrace: TStringList;
    FTransactionId: Int64;
    procedure CheckGates(Req: TIsoMessage);
    procedure RequireOwnedByCustomer(const A: TAccountInfo);
    procedure CheckAppLimits(Resp: TIsoMessage; const Src: TAccountInfo; Amount: Int64; const Business: string);
    procedure Step(const S: string);
    function BusinessDate: string;
    function NewAuthCode: string;
    procedure EchoFields(Req, Resp: TIsoMessage);
    procedure TouchTerminal(const TerminalId: string);
    function TryReplay(Req, Resp: TIsoMessage; const Key: string): Boolean;
    function InsertTransaction(Req: TIsoMessage; const Key, TxType, Status, ResponseCode, AuthCode: string;
      Amount, CardId, DebitId, CreditId, OriginalId: Int64; const Business, Narrative: string): Int64;
    procedure RecordRejected(Req: TIsoMessage; const Key, TxType, ResponseCode, Reason: string;
      Amount, CardId, DebitId, CreditId: Int64);
    function ResolveCard(Req: TIsoMessage): TCardInfo;
    procedure SetBalanceField(Resp: TIsoMessage; AccountId: Int64);
    procedure HandleNetwork(Req, Resp: TIsoMessage);
    procedure HandleFinancial(Req, Resp: TIsoMessage);
    procedure HandleReversal(Req, Resp: TIsoMessage);
  public
    constructor Create(ADb: TDb);
    destructor Destroy; override;
    { Never raises: every failure becomes a response code. }
    function Handle(Req: TIsoMessage): TIsoMessage;
    function TraceText: string;
    property LastTransactionId: Int64 read FTransactionId;
  end;

function TxTypeName(const ProcessingCode: string): string;

implementation

uses sqldb, KvData, AdminOps, Logger, SysState, SysOps, PayTags, TagNames;

const
  GL_CASH_VAULT = '10001';

function TxTypeName(const ProcessingCode: string): string;
begin
  case Copy(ProcessingCode, 1, 2) of
    '00': Result := 'PURCHASE';
    '01': Result := 'CASH_WITHDRAWAL';
    '21': Result := 'CASH_DEPOSIT';
    '31': Result := 'BALANCE_INQUIRY';
    '40': Result := 'TRANSFER';
  else
    Result := 'UNKNOWN';
  end;
end;

constructor TProcessor.Create(ADb: TDb);
begin
  inherited Create;
  FDb := ADb;
  FPosting := TPostingEngine.Create(ADb);
  FTrace := TStringList.Create;
end;

destructor TProcessor.Destroy;
begin
  FPosting.Free;
  FTrace.Free;
  inherited Destroy;
end;

procedure TProcessor.Step(const S: string);
begin
  FTrace.Add(S);
end;

function TProcessor.TraceText: string;
var
  i: Integer;
begin
  Result := '';
  for i := 0 to FTrace.Count - 1 do
  begin
    if i > 0 then
      Result := Result + LineEnding;
    Result := Result + FTrace[i];
  end;
end;

function TProcessor.BusinessDate: string;
begin
  Result := FDb.ScalarStr('SELECT value FROM bank_parameters WHERE name = ''BUSINESS_DATE''', [], '');
  if Result = '' then
    raise Exception.Create('BUSINESS_DATE parameter missing');
end;

function TProcessor.NewAuthCode: string;
begin
  Result := Format('%.6d', [Random(1000000)]);
end;

procedure TProcessor.EchoFields(Req, Resp: TIsoMessage);
const
  Echoed: array[0..14] of Integer = (2, 3, 4, 7, 11, 12, 13, 32, 37, 41, 42, 49, 70, 90, 102);
var
  i: Integer;
begin
  for i := Low(Echoed) to High(Echoed) do
    if Req.Has(Echoed[i]) then
      Resp.SetField(Echoed[i], Req.Raw(Echoed[i]));
  if Req.Has(103) then
    Resp.SetField(103, Req.Raw(103));
end;

procedure TProcessor.TouchTerminal(const TerminalId: string);
begin
  if TerminalId = '' then
    Exit;
  FDb.StartTx;
  FDb.Exec('UPDATE terminals SET last_seen_at = now() WHERE terminal_id = :p1', [TerminalId]);
  FDb.Commit;
end;

{ Idempotency. A terminal that got no answer (timeout, dropped link) sends the
  same request again with the same RRN. We must not charge twice: if we have
  seen this key, we replay the original answer instead of processing again. }
function TProcessor.TryReplay(Req, Resp: TIsoMessage; const Key: string): Boolean;
var
  Q: TSQLQuery;
  ReqAmount: Int64;
begin
  Result := False;
  FDb.StartTx;
  try
    Q := FDb.Open('SELECT transaction_id, response_code, COALESCE(auth_code, ''''), amount, processing_code, status ' +
                  '  FROM transactions WHERE idempotency_key = :p1', [Key]);
    try
      if Q.EOF then
        Exit;
      Result := True;
      FTransactionId := Q.Fields[0].AsLargeInt;
      ReqAmount := StrToInt64Def(Req.F(4), 0);
      if (Q.Fields[4].AsString <> Copy(Req.F(3) + '000000', 1, 6)) or (Req.Has(4) and (Q.Fields[3].AsLargeInt <> ReqAmount)) then
      begin
        Step(Format('DUPLICATE key %s reused for a different request (tx %d)', [Key, FTransactionId]));
        Resp.SetField(39, RC_DUPLICATE);
        Exit;
      end;
      Step(Format('DUPLICATE key %s already processed as tx %d (%s, rc=%s): replaying original response',
        [Key, FTransactionId, Q.Fields[5].AsString, Q.Fields[1].AsString]));
      Resp.SetField(39, Q.Fields[1].AsString);
      if Q.Fields[2].AsString <> '' then
        Resp.SetField(38, Q.Fields[2].AsString);
    finally
      Q.Free;
    end;
  finally
    FDb.Rollback;
  end;
end;

function TProcessor.InsertTransaction(Req: TIsoMessage; const Key, TxType, Status, ResponseCode, AuthCode: string;
  Amount, CardId, DebitId, CreditId, OriginalId: Int64; const Business, Narrative: string): Int64;
begin
  Result := FDb.ScalarInt(
    'INSERT INTO transactions (idempotency_key, mti, processing_code, tx_type, status, response_code, auth_code, ' +
    '  amount, offline, terminal_id, acquirer_id, stan, rrn, transmission_at, card_id, debit_account_id, ' +
    '  credit_account_id, original_transaction_id, business_date, narrative, posted_at, operator_id) ' +
    'VALUES (:p1, :p2, :p3, :p4, :p5, :p6, NULLIF(:p7, ''''), :p8, :p9, NULLIF(:p10, ''''), NULLIF(:p11, ''''), ' +
    '  NULLIF(:p12, ''''), NULLIF(:p13, ''''), NULLIF(:p14, ''''), NULLIF(:p15, 0), NULLIF(:p16, 0), ' +
    '  NULLIF(:p17, 0), NULLIF(:p18, 0), CAST(:p19 AS date), NULLIF(:p20, ''''), ' +
    '  CASE WHEN :p21 THEN clock_timestamp() END, NULLIF(:p22, '''')) RETURNING transaction_id',
    [Key, Req.MTI, Copy(Req.F(3) + '000000', 1, 6), TxType, Status, ResponseCode, AuthCode,
     Amount, Req.MTI = '0220', Req.F(41), Req.F(32), Req.F(11), Req.F(37), Req.F(7),
     CardId, DebitId, CreditId, OriginalId, Business, Copy(Narrative, 1, 120), Status = 'POSTED',
     Ctx.OperatorId], 0);
  FTransactionId := Result;
end;

procedure TProcessor.RecordRejected(Req: TIsoMessage; const Key, TxType, ResponseCode, Reason: string;
  Amount, CardId, DebitId, CreditId: Int64);
begin
  try
    FDb.StartTx;
    InsertTransaction(Req, Key, TxType, 'REJECTED', ResponseCode, '', Amount, CardId, DebitId, CreditId, 0,
      BusinessDate, 'DECLINED: ' + Reason);
    FDb.Commit;
    Step(Format('RECORDED rejected tx %d', [FTransactionId]));
  except
    on E: Exception do
    begin
      FDb.Rollback;
      LogError('record_rejected_failed', ['key', Key, 'error', E.Message]);
      Step('WARN could not record rejection: ' + E.Message);
    end;
  end;
end;

function TProcessor.ResolveCard(Req: TIsoMessage): TCardInfo;
var
  Uid: string;
begin
  if Req.Has(2) then
  begin
    Result := LoadCardByPan(FDb, Req.F(2));
    Step('CARD by PAN ' + MaskPan(Req.F(2)) + ' -> ' + BoolToStr(Result.Found, 'found', 'not found'));
  end
  else
  begin
    Uid := KvGet(Req.F(48), 'UID');
    if Uid = '' then
      raise EDecline.CreateCode(RC_FORMAT_ERROR, 'no card data: send field 2 (PAN) or UID in field 48');
    Result := LoadCardByUid(FDb, Uid);
    Step('CARD by RFID UID ' + UpperCase(Uid) + ' -> ' + BoolToStr(Result.Found, 'found', 'not found'));
  end;
  if Result.Found then
    Step('CARD ' + MaskPan(Result.Pan) + ' status=' + Result.Status + ' expiry=' + Result.Expiry);
end;

{ Field 54, additional amounts: two 20-char entries, ledger and available.
  account type(2) amount type(2) currency(3) C/D(1) amount(12) }
procedure TProcessor.SetBalanceField(Resp: TIsoMessage; AccountId: Int64);
var
  Bal: Int64;
  Sign: string;
begin
  Bal := FPosting.BalanceOf(AccountId);
  if Bal < 0 then Sign := 'D' else Sign := 'C';
  Resp.SetField(54,
    '0001977' + Sign + Format('%.12d', [Abs(Bal)]) +
    '0002977' + Sign + Format('%.12d', [Abs(Bal)]));
end;

{ On the customer channel, money may only leave (or be looked at in) an
  account the customer owns. 57 = not permitted to this cardholder. }
procedure TProcessor.RequireOwnedByCustomer(const A: TAccountInfo);
begin
  if Ctx.CustomerCif = '' then
    Exit;
  if FDb.ScalarInt('SELECT count(*) FROM accounts a JOIN customers c ON c.customer_id = a.customer_id ' +
                   ' WHERE a.account_id = :p1 AND c.cif = :p2', [A.AccountId, Ctx.CustomerCif], 0) = 0 then
    raise EDecline.CreateCode(RC_NOT_PERMITTED_CH,
      Format('account %s does not belong to customer %s', [A.AccountNumber, Ctx.CustomerCif]));
  FTrace.Add(Format('OWNERSHIP %s belongs to customer %s', [A.AccountNumber, Ctx.CustomerCif]));
end;

{ What a customer may send from the app: P2P_TXN_LIMIT per payment and
  P2P_DAILY_LIMIT per customer per business day (0 = none). Only POSTED
  app transfers count: a reversed one gave its money back. On a decline,
  field 48 tells the app which limit and how much is left. }
procedure TProcessor.CheckAppLimits(Resp: TIsoMessage; const Src: TAccountInfo; Amount: Int64; const Business: string);
var
  Sent: Int64;
begin
  if (Ctx.Params.P2PTxnLimit > 0) and (Amount > Ctx.Params.P2PTxnLimit) then
  begin
    Resp.SetField(48, Format('REASON=TXN_LIMIT;LIMIT=%d', [Ctx.Params.P2PTxnLimit]));
    raise EDecline.CreateCode(RC_EXCEEDS_LIMIT, Format('%s is more than the app payment limit %s',
      [FormatMoney(Amount), FormatMoney(Ctx.Params.P2PTxnLimit)]));
  end;
  if Ctx.Params.P2PDailyLimit <= 0 then
    Exit;
  Sent := FDb.ScalarInt(
    'SELECT COALESCE(sum(t.amount), 0)::bigint FROM transactions t ' +
    '  JOIN terminals tm ON tm.terminal_id = t.terminal_id ' +
    '  JOIN accounts a ON a.account_id = t.debit_account_id ' +
    ' WHERE tm.terminal_class = ''CUSTOMER'' AND t.tx_type = ''TRANSFER'' AND t.status = ''POSTED'' ' +
    '   AND t.business_date = CAST(:p1 AS date) ' +
    '   AND a.customer_id = (SELECT customer_id FROM accounts WHERE account_id = :p2)', [Business, Src.AccountId], 0);
  Step(Format('APP LIMITS sent today %s + %s of %s (per payment %s)', [FormatMoney(Sent), FormatMoney(Amount),
    FormatMoney(Ctx.Params.P2PDailyLimit), FormatMoney(Ctx.Params.P2PTxnLimit)]));
  if Sent + Amount > Ctx.Params.P2PDailyLimit then
  begin
    Resp.SetField(48, Format('REASON=DAILY_LIMIT;LIMIT=%d;LEFT=%d', [Ctx.Params.P2PDailyLimit,
      Ctx.Params.P2PDailyLimit - Sent]));
    raise EDecline.CreateCode(RC_EXCEEDS_LIMIT, Format('daily app limit %s: %s already sent today',
      [FormatMoney(Ctx.Params.P2PDailyLimit), FormatMoney(Sent)]));
  end;
end;

{ The gates every request passes before it reaches its handler. }
procedure TProcessor.CheckGates(Req: TIsoMessage);
var
  ProcCode, Token: string;
  Term: TTerminalInfo;
begin
  FDb.StartTx;
  Ctx.Params := LoadParams(FDb);
  Term := LoadTerminal(FDb, Req.F(41));
  FDb.Rollback;
  if Req.MTI = '0800' then
    Exit;
  ProcCode := Copy(Req.F(3) + '000000', 1, 6);

  { 1. A bank that has not been installed does nothing but get installed. }
  if (Ctx.Params.BankStatus <> 'OPEN') and not ((Req.MTI = '0600') and
     ((ProcCode = '900000') or (ProcCode = '909000') or (ProcCode = '992000'))) then
    raise EDecline.CreateCode(RC_INOPERATIVE, 'the bank is not installed yet (BANK_STATUS=' +
      Ctx.Params.BankStatus + '): run the setup first');

  { 2. Who is asking? }
  Token := KvGet(Req.F(48), 'SES');
  if Token <> '' then
    ResolveSession(FDb, Token, FTrace)
  else if Term.Found and (Term.TerminalClass = 'CONSOLE') and (ProcCode <> '990000') and
          not ((Ctx.Params.BankStatus <> 'OPEN') and (Req.MTI = '0600')) then
    raise EDecline.CreateCode(RC_SECURITY, 'the console needs a signed-on operator (SIGNON first)');
  if (Ctx.OperatorId <> '') and not RoleAllows(Ctx.OperatorRole, Req.MTI, ProcCode) then
    raise EDecline.CreateCode(RC_SECURITY, Format('operator %s (%s) may not do %s',
      [Ctx.OperatorId, Ctx.OperatorRole, ActionName(Req.MTI, ProcCode)]));

  { 2b. The customer channel always says which customer it acts for, and
      that customer must exist and be ACTIVE. The channel authenticated the
      person; the core decides what that customer may touch. }
  if Term.Found and (Term.TerminalClass = 'CUSTOMER') then
  begin
    Ctx.CustomerCif := Format('%.8d', [StrToInt64Def(KvGet(Req.F(48), 'CIF'), 0)]);
    if KvGet(Req.F(48), 'CIF') = '' then
      raise EDecline.CreateCode(RC_SECURITY, 'the customer channel must name the customer (field 48 CIF=)');
    FDb.StartTx;
    Token := FDb.ScalarStr('SELECT status FROM customers WHERE cif = :p1', [Ctx.CustomerCif], '');
    FDb.Rollback;
    if Token = '' then
      raise EDecline.CreateCode(RC_SECURITY, 'no customer ' + Ctx.CustomerCif);
    if Token <> 'ACTIVE' then
      raise EDecline.CreateCode(RC_NOT_PERMITTED_CH, 'customer ' + Ctx.CustomerCif + ' is ' + Token);
    FTrace.Add('CUSTOMER ' + Ctx.CustomerCif + ' via ' + Term.TerminalId);
  end;

  { 3. The payment switch. }
  if (Ctx.Params.Authorization = 'STOPPED') and ((Req.MTI = '0200') or (Req.MTI = '0220')) then
    raise EDecline.CreateCode(RC_INOPERATIVE, 'authorizations are stopped by an operator: ' +
      Ctx.Params.AuthorizationReason);
end;

function TProcessor.Handle(Req: TIsoMessage): TIsoMessage;
var
  Audit: Boolean;
begin
  FTrace.Clear;
  FTransactionId := 0;
  Ctx.OperatorId := '';
  Ctx.OperatorRole := '';
  Ctx.SessionToken := '';
  Ctx.CustomerCif := '';
  CountRequest;
  Result := TIsoMessage.Create;
  Result.MTI := Req.ResponseMTI;
  EchoFields(Req, Result);
  Audit := False;
  try
    try
      FDb.EnsureConnected;
    except
      on E: Exception do
      begin
        Step('DATABASE UNAVAILABLE: ' + E.Message);
        Result.SetField(39, '91');
        Exit;
      end;
    end;
    TouchTerminal(Req.F(41));
    Audit := (Req.MTI = '0600') and (Req.F(3) <> '992000');
    CheckGates(Req);
    Audit := (Audit or (Ctx.OperatorId <> '')) and (Req.F(3) <> '992000');
    case Req.MTI of
      '0800': HandleNetwork(Req, Result);
      '0200', '0220': HandleFinancial(Req, Result);
      '0400': HandleReversal(Req, Result);
      '0600': HandleAdmin(FDb, Req, Result, FTrace);
    else
      raise EDecline.CreateCode(RC_INVALID_TXN, 'unsupported message type ' + Req.MTI);
    end;
  except
    on E: EDecline do
    begin
      FDb.Rollback;
      Step('DECLINE ' + E.Code + ': ' + E.Message);
      Result.SetField(39, E.Code);
    end;
    on E: Exception do
    begin
      Step('SYSTEM ERROR ' + E.ClassName + ': ' + E.Message);
      LogError('processing_error', ['mti', Req.MTI, 'stan', Req.F(11), 'error', E.Message]);
      FDb.Disconnect;  { start the next request on a fresh connection }
      Result.SetField(39, RC_SYSTEM_ERROR);
    end;
  end;
  if Audit then
    if FTrace.Count > 0 then
      WriteAudit(FDb, Req, Result, FTrace[FTrace.Count - 1])
    else
      WriteAudit(FDb, Req, Result, '');
end;

procedure TProcessor.HandleNetwork(Req, Resp: TIsoMessage);
var
  Code: string;
  Term: TTerminalInfo;
begin
  Code := Req.F(70);
  case Code of
    '301':
      begin
        FDb.StartTx;
        Resp.SetField(48, 'DB=UP;BUSINESS_DATE=' + BusinessDate);
        FDb.Rollback;
        Step('ECHO ok, database reachable');
        Resp.SetField(39, RC_APPROVED);
      end;
    '001', '002':
      begin
        FDb.StartTx;
        Term := LoadTerminal(FDb, Req.F(41));
        if not Term.Found or (Term.Status <> 'ACTIVE') then
          raise EDecline.CreateCode(RC_NOT_PERMITTED_TRM, 'terminal ' + Req.F(41) + ' cannot sign on');
        FDb.Exec('UPDATE terminals SET signed_on = :p1 WHERE terminal_id = :p2', [Code = '001', Req.F(41)]);
        FDb.Commit;
        if Code = '001' then Step('SIGN-ON ' + Req.F(41)) else Step('SIGN-OFF ' + Req.F(41));
        Resp.SetField(39, RC_APPROVED);
      end;
  else
    raise EDecline.CreateCode(RC_INVALID_TXN, 'unknown network management code ' + Code);
  end;
end;

procedure TProcessor.HandleFinancial(Req, Resp: TIsoMessage);
const
  Required: array[0..4] of Integer = (3, 7, 11, 37, 41);
var
  ProcCode, Key, TxType, Narrative, Business, ToTag: string;
  Amount, TxId, CustomerSideId: Int64;
  Offline: Boolean;
  Term: TTerminalInfo;
  Card: TCardInfo;
  Src, Dst: TAccountInfo;
  i: Integer;
begin
  for i := Low(Required) to High(Required) do
    if not Req.Has(Required[i]) then
      raise EDecline.CreateCode(RC_FORMAT_ERROR, Format('field %d is required', [Required[i]]));

  ProcCode := Req.F(3);
  TxType := TxTypeName(ProcCode);
  Offline := Req.MTI = '0220';
  Key := Req.F(41) + ':' + Req.F(37);
  Amount := StrToInt64Def(Req.F(4), 0);
  if Offline then
    Step(Format('RECEIVED offline advice %s %s key=%s', [TxType, FormatMoney(Amount), Key]))
  else
    Step(Format('RECEIVED %s %s key=%s', [TxType, FormatMoney(Amount), Key]));

  if TryReplay(Req, Resp, Key) then
    Exit;

  Card.CardId := 0;
  Src.AccountId := 0;
  Dst.AccountId := 0;
  CustomerSideId := 0;
  try
    FDb.StartTx;
    Business := BusinessDate;

    { -- VALIDATING -- }
    if Req.Has(49) and (Req.F(49) <> '977') then
      raise EDecline.CreateCode(RC_INVALID_TXN, 'currency ' + Req.F(49) + ' not supported (BAM = 977)');
    if (TxType <> 'BALANCE_INQUIRY') and (Amount <= 0) then
      raise EDecline.CreateCode(RC_INVALID_AMOUNT, 'amount must be greater than zero');
    if Offline and (TxType <> 'PURCHASE') then
      raise EDecline.CreateCode(RC_INVALID_TXN, 'only purchases can be captured offline');

    Term := LoadTerminal(FDb, Req.F(41));
    RequireTerminalAllowed(Term, ProcCode);
    Step(Format('TERMINAL %s class=%s ok', [Term.TerminalId, Term.TerminalClass]));

    case TxType of
      'PURCHASE':
        begin
          Card := ResolveCard(Req);
          RequireCardUsable(Card);
          Src := LoadAccountById(FDb, Card.AccountId);
          RequireAccountUsable(Src, 'cardholder');
          Dst := LoadAccountById(FDb, Term.SettlementAccountId);
          RequireAccountUsable(Dst, 'merchant settlement');
          CustomerSideId := Src.AccountId;
          Narrative := 'POS ' + Term.MerchantName + ' ' + Term.TerminalId;
          { A per-transaction ceiling for online card purchases (bank
            parameter CARD_TXN_LIMIT, 0 = none). Offline advices were
            already approved by the terminal against its own offline limit. }
          if not Offline and (Ctx.Params.CardTxnLimit > 0) and (Amount > Ctx.Params.CardTxnLimit) then
            raise EDecline.CreateCode(RC_EXCEEDS_LIMIT, Format('amount %s exceeds the card transaction limit %s',
              [FormatMoney(Amount), FormatMoney(Ctx.Params.CardTxnLimit)]));
          if Offline and (Amount > Term.OfflineLimit) then
            Step(Format('WARN offline amount %s exceeds terminal offline limit %s',
              [FormatMoney(Amount), FormatMoney(Term.OfflineLimit)]));
        end;
      'CASH_WITHDRAWAL':
        begin
          Src := LoadAccountByNumber(FDb, Req.F(102));
          RequireCustomerAccountOrPrivileged(Src, Term, 'source (field 102)');
          Dst := LoadGlAccount(FDb, GL_CASH_VAULT, Ctx.Params.BranchCode);
          RequireAccountUsable(Dst, 'cash vault GL');
          CustomerSideId := Src.AccountId;
          Narrative := 'CASH WITHDRAWAL ' + Term.TerminalId;
          { the teller's reason, which the customer sees in the app }
          if KvGet(Req.F(48), 'MEMO') <> '' then
            Narrative := KvGet(Req.F(48), 'MEMO');
        end;
      'CASH_DEPOSIT':
        begin
          Src := LoadGlAccount(FDb, GL_CASH_VAULT, Ctx.Params.BranchCode);
          RequireAccountUsable(Src, 'cash vault GL');
          Dst := LoadAccountByNumber(FDb, Req.F(103));
          RequireCustomerAccountOrPrivileged(Dst, Term, 'destination (field 103)');
          CustomerSideId := Dst.AccountId;
          Narrative := 'CASH DEPOSIT ' + Term.TerminalId;
          if KvGet(Req.F(48), 'MEMO') <> '' then
            Narrative := KvGet(Req.F(48), 'MEMO');
        end;
      'TRANSFER':
        begin
          Src := LoadAccountByNumber(FDb, Req.F(102));
          RequireCustomerAccountOrPrivileged(Src, Term, 'source (field 102)');
          RequireOwnedByCustomer(Src);
          { The payee: a payment tag (field 48 TO_ALIAS=) or an account
            number (field 103). The customer channel pays other people only
            through the tag directory; by account number it can only move
            money between the customer's own accounts. }
          ToTag := NormaliseTag(KvGet(Req.F(48), 'TO_ALIAS'));
          if ToTag <> '' then
          begin
            if Req.Has(103) then
              raise EDecline.CreateCode(RC_FORMAT_ERROR, 'send either field 103 or TO_ALIAS, not both');
            Dst := LoadAccountById(FDb, ResolveTag(FDb, ToTag, FTrace));
            RequireCustomerAccountOrPrivileged(Dst, Term, 'payee');
          end
          else
          begin
            Dst := LoadAccountByNumber(FDb, Req.F(103));
            RequireCustomerAccountOrPrivileged(Dst, Term, 'destination (field 103)');
            if Ctx.CustomerCif <> '' then
              RequireOwnedByCustomer(Dst);
          end;
          if Ctx.CustomerCif <> '' then
            CheckAppLimits(Resp, Src, Amount, Business);
          CustomerSideId := Src.AccountId;
          Narrative := 'TRANSFER ' + Src.AccountNumber + ' > ' + Dst.AccountNumber;
          { paid by tag: neither side learns the other's account number }
          if ToTag <> '' then
            Narrative := 'PAYMENT TO @' + ToTag;
          if KvGet(Req.F(48), 'MEMO') <> '' then
            Narrative := KvGet(Req.F(48), 'MEMO');
        end;
      'BALANCE_INQUIRY':
        begin
          if Req.Has(2) or (KvGet(Req.F(48), 'UID') <> '') then
          begin
            Card := ResolveCard(Req);
            RequireCardUsable(Card);
            Src := LoadAccountById(FDb, Card.AccountId);
          end
          else
            Src := LoadAccountByNumber(FDb, Req.F(102));
          RequireCustomerAccountOrPrivileged(Src, Term, 'inquired');
          RequireOwnedByCustomer(Src);
          InsertTransaction(Req, Key, TxType, 'POSTED', RC_APPROVED, '', 0, Card.CardId, 0, 0, 0,
            Business, 'BALANCE INQUIRY ' + Term.TerminalId);
          SetBalanceField(Resp, Src.AccountId);
          Step(Format('BALANCE %s = %s (inquiry only, nothing posted)', [Src.AccountNumber,
            FormatMoney(FPosting.BalanceOf(Src.AccountId))]));
          FDb.Commit;
          Resp.SetField(39, RC_APPROVED);
          Exit;
        end;
    else
      raise EDecline.CreateCode(RC_INVALID_TXN, 'unsupported processing code ' + ProcCode);
    end;

    if Src.AccountId = Dst.AccountId then
      raise EDecline.CreateCode(RC_INVALID_TXN, 'source and destination are the same account');
    Step(Format('ACCOUNTS debit %s / credit %s', [Src.AccountNumber, Dst.AccountNumber]));

    { -- AUTHORIZED + POSTED -- }
    TxId := InsertTransaction(Req, Key, TxType, 'POSTED', RC_APPROVED, NewAuthCode, Amount, Card.CardId,
      Src.AccountId, Dst.AccountId, 0, Business, Narrative);
    FPosting.Post(TxId, [Leg(Src.AccountId, -Amount), Leg(Dst.AccountId, Amount)], Business,
      not Offline, FTrace);
    Resp.SetField(38, FDb.ScalarStr('SELECT auth_code FROM transactions WHERE transaction_id = :p1', [TxId], ''));
    SetBalanceField(Resp, CustomerSideId);
    FDb.Commit;
    Step(Format('COMMIT tx %d posted, business date %s', [TxId, Business]));
    Resp.SetField(39, RC_APPROVED);
  except
    on E: EDecline do
    begin
      FDb.Rollback;
      Step('DECLINE ' + E.Code + ': ' + E.Message);
      Resp.SetField(39, E.Code);
      Resp.ClearField(38);
      Resp.ClearField(54);
      RecordRejected(Req, Key, TxType, E.Code, E.Message, Amount, Card.CardId, Src.AccountId, Dst.AccountId);
    end;
  end;
end;

{ Reversal (0400). Undoes a posted transaction by posting its mirror image.
  Field 90 identifies the original: MTI(4) STAN(6) transmission time(10)
  acquirer(11) forwarder(11). The original stays in the ledger forever;
  history is never deleted, only counter-booked. }
procedure TProcessor.HandleReversal(Req, Resp: TIsoMessage);
var
  F90, OrigMti, OrigStan, OrigTime, Key, Business, Status, OrigProc: string;
  OrigId, OrigAmount, RevId, ReversedBy, OrigDebit, OrigCredit, OrigCard: Int64;
  Legs: TLegs;
  Q: TSQLQuery;
begin
  if not (Req.Has(11) and Req.Has(37) and Req.Has(41) and Req.Has(90)) then
    raise EDecline.CreateCode(RC_FORMAT_ERROR, 'reversal needs fields 11, 37, 41 and 90');
  F90 := Req.Raw(90);
  OrigMti := Copy(F90, 1, 4);
  OrigStan := Copy(F90, 5, 6);
  OrigTime := Copy(F90, 11, 10);
  Key := Req.F(41) + ':' + Req.F(37) + ':R';
  Step(Format('RECEIVED REVERSAL of %s stan=%s time=%s terminal=%s', [OrigMti, OrigStan, OrigTime, Req.F(41)]));

  if TryReplay(Req, Resp, Key) then
    Exit;

  OrigId := 0;
  OrigAmount := 0;
  try
    FDb.StartTx;
    Business := BusinessDate;
    Q := FDb.Open(
      'SELECT transaction_id, status, amount, processing_code, COALESCE(reversed_by_id, 0), ' +
      '       COALESCE(debit_account_id, 0), COALESCE(credit_account_id, 0), COALESCE(card_id, 0) ' +
      '  FROM transactions ' +
      ' WHERE terminal_id = :p1 AND stan = :p2 AND transmission_at = :p3 AND mti = :p4 ' +
      ' ORDER BY transaction_id DESC LIMIT 1 FOR UPDATE',
      [Req.F(41), OrigStan, OrigTime, OrigMti]);
    try
      if Q.EOF then
        raise EDecline.CreateCode(RC_NO_ORIGINAL, 'original transaction not found');
      OrigId := Q.Fields[0].AsLargeInt;
      Status := Q.Fields[1].AsString;
      OrigAmount := Q.Fields[2].AsLargeInt;
      OrigProc := Q.Fields[3].AsString;
      ReversedBy := Q.Fields[4].AsLargeInt;
      OrigDebit := Q.Fields[5].AsLargeInt;
      OrigCredit := Q.Fields[6].AsLargeInt;
      OrigCard := Q.Fields[7].AsLargeInt;
    finally
      Q.Free;
    end;
    Step(Format('ORIGINAL tx %d %s %s status=%s', [OrigId, TxTypeName(OrigProc), FormatMoney(OrigAmount), Status]));

    if Status = 'REVERSED' then
    begin
      FDb.Rollback;
      Step(Format('ALREADY REVERSED by tx %d: acknowledged, nothing posted', [ReversedBy]));
      Resp.SetField(39, RC_APPROVED);
      Exit;
    end;
    if Status = 'REJECTED' then
    begin
      FDb.Rollback;
      Step('ORIGINAL WAS DECLINED: no money moved, nothing to reverse, acknowledged');
      Resp.SetField(39, RC_APPROVED);
      Exit;
    end;
    if Req.Has(4) and (StrToInt64Def(Req.F(4), -1) <> OrigAmount) then
      raise EDecline.CreateCode(RC_INVALID_AMOUNT, 'partial reversals are not supported');

    { mirror image of the original's legs }
    SetLength(Legs, 0);
    Q := FDb.Open('SELECT account_id, amount FROM ledger_entries WHERE transaction_id = :p1 ORDER BY entry_id',
      [OrigId]);
    try
      while not Q.EOF do
      begin
        SetLength(Legs, Length(Legs) + 1);
        Legs[High(Legs)] := Leg(Q.Fields[0].AsLargeInt, -Q.Fields[1].AsLargeInt);
        Q.Next;
      end;
    finally
      Q.Free;
    end;

    RevId := InsertTransaction(Req, Key, 'REVERSAL', 'POSTED', RC_APPROVED, NewAuthCode, OrigAmount, OrigCard,
      OrigCredit, OrigDebit, OrigId, Business, Format('REVERSAL OF TX %d', [OrigId]));
    FPosting.Post(RevId, Legs, Business, False, FTrace);
    FDb.Exec('UPDATE transactions SET status = ''REVERSED'', reversed_by_id = :p1 WHERE transaction_id = :p2',
      [RevId, OrigId]);
    Resp.SetField(38, FDb.ScalarStr('SELECT auth_code FROM transactions WHERE transaction_id = :p1', [RevId], ''));
    FDb.Commit;
    Step(Format('COMMIT reversal tx %d posted; tx %d marked REVERSED', [RevId, OrigId]));
    Resp.SetField(39, RC_APPROVED);
  except
    on E: EDecline do
    begin
      FDb.Rollback;
      Step('DECLINE ' + E.Code + ': ' + E.Message);
      Resp.SetField(39, E.Code);
      if E.Code <> RC_NO_ORIGINAL then
        RecordRejected(Req, Key, 'REVERSAL', E.Code, E.Message, OrigAmount, 0, 0, 0);
    end;
  end;
end;

initialization
  Randomize;

end.
