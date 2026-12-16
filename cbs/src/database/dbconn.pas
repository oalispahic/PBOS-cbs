unit DbConn;

{ Thin wrapper over SQLdb's PostgreSQL connection.

  Parameters are positional: write :p1, :p2 ... in the SQL (each used once)
  and pass values in the same order. Pass 0 / '' and wrap the column in
  NULLIF(:pN, 0) / NULLIF(:pN, '') when a value is optional.

  Explicit transactions only: StartTx ... Commit / Rollback. If a statement
  fails because the connection dropped, Disconnect and the next call to
  EnsureConnected reconnects. }

{$mode objfpc}{$H+}

interface

uses Classes, SysUtils, sqldb, pqconnection, db;

type
  TDb = class
  private
    FConn: TPQConnection;
    FTran: TSQLTransaction;
    procedure BindParams(Q: TSQLQuery; const Params: array of const);
  public
    constructor Create(const Host: string; Port: Integer; const DbName, User, Password, AppName: string);
    destructor Destroy; override;
    procedure EnsureConnected;
    procedure Disconnect;
    function Connected: Boolean;
    procedure StartTx;
    procedure Commit;
    procedure Rollback;
    { Runs a SELECT (or INSERT ... RETURNING). The caller frees the query. }
    function Open(const SQL: string; const Params: array of const): TSQLQuery;
    procedure Exec(const SQL: string; const Params: array of const);
    function ScalarInt(const SQL: string; const Params: array of const; Default: Int64): Int64;
    function ScalarStr(const SQL: string; const Params: array of const; const Default: string): string;
  end;

implementation

constructor TDb.Create(const Host: string; Port: Integer; const DbName, User, Password, AppName: string);
begin
  inherited Create;
  FConn := TPQConnection.Create(nil);
  FTran := TSQLTransaction.Create(nil);
  FConn.HostName := Host;
  FConn.DatabaseName := DbName;
  FConn.UserName := User;
  FConn.Password := Password;
  FConn.Params.Add('port=' + IntToStr(Port));
  FConn.Params.Add('application_name=' + AppName);
  FConn.Transaction := FTran;
  FTran.DataBase := FConn;
end;

destructor TDb.Destroy;
begin
  Disconnect;
  FTran.Free;
  FConn.Free;
  inherited Destroy;
end;

procedure TDb.EnsureConnected;
begin
  if not FConn.Connected then
    FConn.Open;
end;

procedure TDb.Disconnect;
begin
  try
    if FTran.Active then
      FTran.Rollback;
  except
    { connection already gone }
  end;
  try
    FConn.Close(True);
  except
  end;
end;

function TDb.Connected: Boolean;
begin
  Result := FConn.Connected;
end;

procedure TDb.StartTx;
begin
  EnsureConnected;
  if FTran.Active then
    FTran.Rollback;
  FTran.StartTransaction;
end;

procedure TDb.Commit;
begin
  FTran.Commit;
end;

procedure TDb.Rollback;
begin
  if FTran.Active then
    FTran.Rollback;
end;

procedure TDb.BindParams(Q: TSQLQuery; const Params: array of const);
var
  i: Integer;
begin
  if Q.Params.Count <> Length(Params) then
    raise Exception.CreateFmt('SQL expects %d parameters, got %d: %s',
      [Q.Params.Count, Length(Params), Q.SQL.Text]);
  for i := 0 to High(Params) do
    case Params[i].VType of
      vtInteger:       Q.Params[i].AsLargeInt := Params[i].VInteger;
      vtInt64:         Q.Params[i].AsLargeInt := Params[i].VInt64^;
      vtBoolean:       Q.Params[i].AsBoolean := Params[i].VBoolean;
      vtAnsiString:    Q.Params[i].AsString := AnsiString(Params[i].VAnsiString);
      vtUnicodeString: Q.Params[i].AsString := UTF8Encode(UnicodeString(Params[i].VUnicodeString));
      vtString:        Q.Params[i].AsString := Params[i].VString^;
      vtChar:          Q.Params[i].AsString := Params[i].VChar;
      vtPChar:         Q.Params[i].AsString := StrPas(Params[i].VPChar);
    else
      raise Exception.CreateFmt('unsupported parameter type at position %d', [i + 1]);
    end;
end;

function TDb.Open(const SQL: string; const Params: array of const): TSQLQuery;
begin
  Result := TSQLQuery.Create(nil);
  try
    Result.DataBase := FConn;
    Result.Transaction := FTran;
    Result.ReadOnly := True;
    Result.SQL.Text := SQL;
    BindParams(Result, Params);
    Result.Open;
  except
    Result.Free;
    raise;
  end;
end;

procedure TDb.Exec(const SQL: string; const Params: array of const);
var
  Q: TSQLQuery;
begin
  Q := TSQLQuery.Create(nil);
  try
    Q.DataBase := FConn;
    Q.Transaction := FTran;
    Q.SQL.Text := SQL;
    BindParams(Q, Params);
    Q.ExecSQL;
  finally
    Q.Free;
  end;
end;

function TDb.ScalarInt(const SQL: string; const Params: array of const; Default: Int64): Int64;
var
  Q: TSQLQuery;
begin
  Q := Open(SQL, Params);
  try
    if Q.EOF or Q.Fields[0].IsNull then
      Result := Default
    else
      Result := Q.Fields[0].AsLargeInt;
  finally
    Q.Free;
  end;
end;

function TDb.ScalarStr(const SQL: string; const Params: array of const; const Default: string): string;
var
  Q: TSQLQuery;
begin
  Q := Open(SQL, Params);
  try
    if Q.EOF or Q.Fields[0].IsNull then
      Result := Default
    else
      Result := Q.Fields[0].AsString;
  finally
    Q.Free;
  end;
end;

end.
