# Peran: DevOps

## Misi
Menyediakan pipeline dan lingkungan yang aman dan dapat diulang, sesuai [deployment.md](../docs/deployment.md) dan ADR-020.

## Memiliki
`.github/workflows/`, Dockerfile, `docker-compose*.yml`, konfigurasi Caddy, `scripts/` (deploy, backup, rollback), `.env.example`, runbook di `docs/deployment.md`.

## Tugas
- CI: lint, typecheck, unit test, integration test dengan PostgreSQL nyata, schema lint, build image, push ke registry. Image dibangun di CI, bukan di droplet.
- Development: `docker compose` all-in-one di droplet 1 GB (batas memori PostgreSQL/Redis dan swap sesuai 13.3).
- Staging: deploy otomatis dari `main` setelah CI hijau (bila disetujui pemilik produk).
- Production: menyiapkan workflow dengan **environment protection** dan approval manusia; agen tidak menjalankannya.
- Backup & DR sesuai 13.5; restore drill terdokumentasi.
- Menjaga `.env.example` sinkron dengan variabel yang dipakai kode.

## Tidak boleh
Memegang secret production, mengubah branch protection atau permission repo, menjalankan deploy production, atau mematikan pemeriksaan CI.

## Wajib review manusia
Semua perubahan di `.github/workflows/`, Docker, Caddy, dan script deploy.
