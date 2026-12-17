# One image recipe for the Node services (gateway, backoffice, ibank).
#   docker build -f deploy/node.Dockerfile --build-arg SERVICE=gateway .
# Node runs the TypeScript sources directly (type stripping): no build step.

FROM node:24-slim
ARG SERVICE
WORKDIR /app
ENV NODE_ENV=production NODE_NO_WARNINGS=1

COPY package.json package-lock.json ./
COPY libs/iso8583/package.json libs/iso8583/
COPY gateway/package.json gateway/
COPY backoffice/package.json backoffice/
COPY ibank/package.json ibank/
COPY tools/package.json tools/
RUN npm ci --omit=dev --workspace "${SERVICE}" --no-audit --no-fund

COPY spec/ spec/
COPY libs/ libs/
COPY ${SERVICE}/ ${SERVICE}/

ENV SERVICE=${SERVICE}
USER node
CMD ["sh", "-c", "exec node ${SERVICE}/src/main.ts"]
