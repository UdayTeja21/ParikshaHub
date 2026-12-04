.PHONY: up down logs test scenario load scale-scoring scale-admit

up:
	docker compose up --build -d

down:
	docker compose down -v

logs:
	docker compose logs -f

test:
	docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run test

scenario:
	docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run scenario -- $(ARGS)

load:
	docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run loadtest

scale-scoring:
	docker compose up -d --scale scoring-worker=$(N)

scale-admit:
	docker compose up -d --scale admit-card-worker=$(N)
