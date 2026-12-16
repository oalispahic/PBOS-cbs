PROJECT = cbsd

SRC = src
BIN = bin
BUILD = build

FPC = fpc

UNIT_DIRS = \
	-Fu$(SRC) \
	-Fu$(SRC)/common \
	-Fu$(SRC)/protocol \
	-Fu$(SRC)/database \
	-Fu$(SRC)/accounts \
	-Fu$(SRC)/ledger \
	-Fu$(SRC)/authorization \
	-Fu$(SRC)/transactions \
	-Fu$(SRC)/reconciliation \
	-Fu$(SRC)/network

FPCFLAGS = -Mobjfpc -Sh -O2 -vewn $(UNIT_DIRS) -FU$(BUILD)/

# On macOS with Homebrew, libpq is not on the default library path.
ifeq ($(shell uname -s),Darwin)
RUN_ENV = CBS_LIBPQ_PATH=$${CBS_LIBPQ_PATH:-$(shell brew --prefix libpq 2>/dev/null)/lib/libpq.5.dylib}
endif

.PHONY: all build run test clean

all: build

build:
	mkdir -p $(BIN) $(BUILD)
	$(FPC) $(FPCFLAGS) -o$(BIN)/$(PROJECT) $(SRC)/main.pas

run: build
	CBS_SPEC_PATH=../spec/iso8583/fields.json $(RUN_ENV) ./$(BIN)/$(PROJECT)

# Unit tests (no database needed): account numbers, Luhn, ISO 8583 codec.
test:
	mkdir -p $(BIN) $(BUILD)/tests
	$(FPC) $(FPCFLAGS) -Fu$(SRC) -FU$(BUILD)/tests/ -o$(BIN)/unittests tests/unittests.pas
	./$(BIN)/unittests ../spec/iso8583/fields.json

clean:
	rm -rf $(BUILD) $(BIN)
