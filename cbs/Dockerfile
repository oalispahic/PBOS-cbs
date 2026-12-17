# Core banking system (cbsd) and the operator console (marex): compiled with
# Free Pascal, unit tests run during the build (a failing test fails the
# image), shipped on a slim Debian runtime.
# Build context is the repository root (the CBS needs spec/).

FROM debian:trixie-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends fp-compiler fp-units-rtl fp-units-base fp-units-fcl fp-units-db fp-units-net libc6-dev make \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY spec/ spec/
COPY cbs/ cbs/
WORKDIR /src/cbs
RUN make clean build test

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpq5 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home-dir /var/lib/pbos --shell /usr/sbin/nologin pbos \
 && mkdir -p /var/lib/pbos/journal && chown pbos /var/lib/pbos/journal
COPY --from=build /src/cbs/bin/cbsd /usr/local/bin/cbsd
COPY --from=build /src/cbs/bin/marex /usr/local/bin/marex
COPY spec/iso8583/ /opt/pbos/spec/iso8583/
ENV CBS_LISTEN_HOST=0.0.0.0 \
    CBS_PORT=7000 \
    CBS_SPEC_PATH=/opt/pbos/spec/iso8583/fields.json \
    CBS_JOURNAL_DIR=/var/lib/pbos/journal \
    CBS_LIBPQ_PATH=libpq.so.5
USER pbos
EXPOSE 7000
CMD ["cbsd"]
