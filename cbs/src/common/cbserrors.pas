unit CbsErrors;

{ Exception types used across the CBS.

  EDecline is not an error in the program: it is the normal way a business
  rule says "no". It carries the ISO 8583 response code (field 39) that goes
  back to the terminal, e.g. 51 = insufficient funds. Raising it anywhere
  inside a posting aborts the database transaction, so nothing half-posts. }

{$mode objfpc}{$H+}

interface

uses SysUtils;

type
  EDecline = class(Exception)
  public
    Code: string;
    constructor CreateCode(const ACode, AReason: string);
  end;

  EIsoFormat = class(Exception);

const
  RC_APPROVED          = '00';
  RC_DO_NOT_HONOR      = '05';
  RC_INVALID_TXN       = '12';
  RC_INVALID_AMOUNT    = '13';
  RC_NO_SUCH_CARD      = '14';
  RC_NO_ORIGINAL       = '25';
  RC_FORMAT_ERROR      = '30';
  RC_LOST_CARD         = '41';
  RC_STOLEN_CARD       = '43';
  RC_INSUFFICIENT      = '51';
  RC_NO_SUCH_ACCOUNT   = '52';
  RC_EXPIRED_CARD      = '54';
  RC_NOT_PERMITTED_CH  = '57';
  RC_NOT_PERMITTED_TRM = '58';
  RC_EXCEEDS_LIMIT     = '61';
  RC_RESTRICTED_CARD   = '62';
  RC_SECURITY          = '63';
  RC_ACCOUNT_INACTIVE  = '78';
  RC_INOPERATIVE       = '91';
  RC_DUPLICATE         = '94';
  RC_SYSTEM_ERROR      = '96';

implementation

constructor EDecline.CreateCode(const ACode, AReason: string);
begin
  inherited Create(AReason);
  Code := ACode;
end;

end.
