# Convenience targets for the whole repository. Each component also has its
# own tooling (cbs/Makefile, npm workspaces).

.PHONY: help up down logs ps test test-cbs test-js e2e typecheck cbs migrate

help:
	@echo "make up         build and start everything with Docker Compose"
	@echo "make down       stop everything (data volumes are kept)"
	@echo "make logs       follow logs of all services"
	@echo "make test       unit tests: CBS (Pascal) + codec (JS) + type-check"
	@echo "make e2e        end-to-end banking scenarios against a running stack"
	@echo "make cbs        build the CBS natively"

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f --tail=100

ps:
	docker compose ps

test: test-cbs test-js typecheck

test-cbs:
	$(MAKE) -C cbs test

test-js:
	npm test

typecheck:
	npm run typecheck

# Against the compose stack: CBS is internal, so run the tests inside the network.
e2e:
	docker compose run --rm --no-deps -v "$$PWD/tools:/app/tools:ro" -e CBS_HOST=cbs -e GATEWAY_HOST=gateway -e GATEWAY_PORT=5000 \
	  -e GATEWAY_HTTP=http://gateway:8080 -e IBANK_URL=http://ibank:8100 --entrypoint sh backoffice \
	  -c "cd /app && node --test --test-concurrency=1 tools/e2e/*.test.ts"

cbs:
	$(MAKE) -C cbs build
