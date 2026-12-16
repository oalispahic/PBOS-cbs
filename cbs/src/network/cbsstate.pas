unit CbsState;

{ Process-wide singletons, created once by main and used by the server. }

{$mode objfpc}{$H+}

interface

uses Processor;

var
  Processor_: TProcessor = nil;

implementation

end.
