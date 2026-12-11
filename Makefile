# Makefile — satu pintu masuk untuk lingkungan development (R0-05).
#
# Semua target berjalan di DEPAN. Tidak ada `&`, tidak ada background process:
# `make up` menyalakan container (docker yang men-daemonize, bukan shell kita),
# lalu keluar. `make dev` menjalankan server + web di terminal Anda.
#
# Nama folder server dibaca dari SATU sumber (packages/config/workspace-roots.mjs),
# bukan ditulis ulang di sini. `make check` memastikan compose dan sumber itu
# tidak berbeda pendapat.

SHELL := /bin/bash
.DEFAULT_GOAL := help

# Satu-satunya pembacaan nama folder aplikasi server.
SERVER_DIR := $(shell node --input-type=module -e "import('./packages/config/workspace-roots.mjs').then((m)=>process.stdout.write(m.server))")
WEB_DIR    := $(shell node --input-type=module -e "import('./packages/config/workspace-roots.mjs').then((m)=>process.stdout.write(m.web))")

COMPOSE := docker compose

# Diteruskan ke compose supaya `make up` dan `docker compose up` tidak bisa
# berbeda pendapat soal nama folder server.
export SOLVA_SERVER_DIR := $(SERVER_DIR)

.PHONY: help
help: ## Tampilkan daftar target
	@echo "Solva — lingkungan development"
	@echo ""
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'
	@echo ""
	@echo "Server app: apps/$(SERVER_DIR)   Web app: apps/$(WEB_DIR)"

.PHONY: check
check: ## Pastikan nama folder server konsisten di semua tempat
	@set -eu; \
	if [ -z "$(SERVER_DIR)" ]; then \
		echo "GAGAL: tidak bisa membaca 'server' dari packages/config/workspace-roots.mjs"; exit 1; \
	fi; \
	if [ ! -d "apps/$(SERVER_DIR)" ]; then \
		echo "GAGAL: apps/$(SERVER_DIR) tidak ada (workspace-roots.mjs menyebut '$(SERVER_DIR)')"; exit 1; \
	fi; \
	compose_default="$$(grep -oE 'SOLVA_SERVER_DIR:-[a-z]+' docker-compose.yml | head -1 | sed 's/.*:-//')"; \
	if [ "$$compose_default" != "$(SERVER_DIR)" ]; then \
		echo "GAGAL: docker-compose.yml default SOLVA_SERVER_DIR='$$compose_default' != '$(SERVER_DIR)'"; \
		echo "       Ubah keduanya bersamaan, atau cukup workspace-roots.mjs bila compose memakai variabel."; \
		exit 1; \
	fi; \
	echo "OK: server=apps/$(SERVER_DIR), web=apps/$(WEB_DIR), compose default=$$compose_default"

.PHONY: env
env: ## Salin .env.example -> .env bila belum ada (tidak pernah menimpa)
	@if [ -f .env ]; then \
		echo ".env sudah ada — tidak ditimpa."; \
	else \
		cp .env.example .env; \
		echo ".env dibuat dari .env.example. Isi SESSION_SECRET sebelum dipakai bersama."; \
	fi

.PHONY: install
install: ## Pasang dependensi dengan lockfile terkunci
	pnpm install --frozen-lockfile

.PHONY: up
up: env ## Nyalakan PostgreSQL + Redis + Caddy (blueprint 13.3)
	@if [ ! -f /swapfile ]; then \
		echo "PERINGATAN: /swapfile tidak ada. Droplet 1 GB akan kehabisan memori saat build."; \
		echo "           Jalankan sekali: sudo make swap   (lihat docs/deployment.md 13.3.1)"; \
	fi
	$(COMPOSE) up -d postgres redis caddy
	@echo ""
	@echo "Menunggu PostgreSQL siap..."
	@$(COMPOSE) exec -T postgres sh -c 'until pg_isready -U "$${POSTGRES_USER:-solva}" -d "$${POSTGRES_DB:-solva}" >/dev/null 2>&1; do sleep 1; done'
	@echo "PostgreSQL siap di 127.0.0.1:5432 (user solva, db solva)."
	@echo "Redis siap di 127.0.0.1:6379. Caddy di http://localhost:8080."

.PHONY: up-app
up-app: env ## Nyalakan juga server di dalam compose (profil app)
	SOLVA_SERVER_DIR=$(SERVER_DIR) $(COMPOSE) --profile app up -d --build

.PHONY: down
down: ## Hentikan container (volume tetap, data tidak hilang)
	$(COMPOSE) --profile app down

.PHONY: destroy
destroy: ## Hentikan container DAN hapus volume (data development hilang)
	@read -r -p "Hapus semua data development (pgdata, redisdata)? [y/N] " ans; \
	if [ "$$ans" = "y" ] || [ "$$ans" = "Y" ]; then \
		$(COMPOSE) --profile app down -v; \
		echo "Volume dihapus."; \
	else \
		echo "Dibatalkan."; \
	fi

.PHONY: logs
logs: ## Ikuti log semua container
	$(COMPOSE) logs -f --tail=100

.PHONY: ps
ps: ## Status container
	$(COMPOSE) ps

.PHONY: dev
dev: env ## Jalankan server + web di terminal ini (tanpa background)
	pnpm dev

.PHONY: build
build: ## Build semua paket & aplikasi
	pnpm build

.PHONY: test
test: ## Unit test
	pnpm test

.PHONY: lint
lint: ## ESLint + Prettier --check
	pnpm lint
	pnpm format:check

.PHONY: typecheck
typecheck: ## tsc --noEmit di semua paket
	pnpm typecheck

.PHONY: health
health: ## GET /health pada server lokal (harus 200)
	@set -eu; \
	url="$${API_BASE_URL:-http://127.0.0.1:3000}/health"; \
	code="$$(curl -s -o /tmp/solva-health.json -w '%{http_code}' "$$url")"; \
	echo "GET $$url -> $$code"; \
	cat /tmp/solva-health.json; echo; \
	[ "$$code" = "200" ]

.PHONY: migrate
migrate: ## Jalankan migration (placeholder sampai R0-06 menambahkan schema)
	@echo "Belum ada migration: schema R0 dimiliki R0-06 (Data Engineer)."
	@echo "Perintah ini sengaja gagal lantang daripada berpura-pura berhasil."
	@echo "Setelah R0-06 merge, target ini memanggil drizzle-kit migrate."
	@exit 1

.PHONY: swap
swap: ## Buat swap 2 GB (sekali per droplet; butuh sudo)
	@if [ -f /swapfile ]; then \
		echo "/swapfile sudah ada:"; swapon --show; exit 0; \
	fi
	sudo fallocate -l 2G /swapfile
	sudo chmod 600 /swapfile
	sudo mkswap /swapfile
	sudo swapon /swapfile
	@if ! grep -q '^/swapfile' /etc/fstab; then \
		echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null; \
		echo "Ditambahkan ke /etc/fstab (bertahan setelah reboot)."; \
	fi
	@echo ""
	@echo "Swap aktif:"; swapon --show; free -h
	@echo "vm.swappiness=10 disarankan untuk droplet kecil:"
	@echo "  echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-solva-swap.conf && sudo sysctl --system"
