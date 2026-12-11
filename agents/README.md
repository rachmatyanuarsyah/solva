# Tim Agen Solva

Definisi peran untuk tim agen Teamily. Setiap agen membaca [../AGENTS.md](../AGENTS.md) lebih dulu, lalu file perannya. Satu artefak punya **satu pemilik**; agen lain boleh mengusulkan perubahan lewat PR, pemilik yang menyetujui.

| Peran | File | Memiliki |
|---|---|---|
| Product / PM | [pm.md](pm.md) | Backlog dan issue, `docs/prd.md`, `docs/requirements/`, `docs/user-stories.md`, `docs/roadmap.md` |
| Arsitek | [architect.md](architect.md) | `docs/architecture.md`, `docs/adr/`, `docs/data-model.md`, `docs/api.md`, `api/openapi.yaml` |
| Backend | [backend.md](backend.md) | `apps/server`, `apps/worker`, `packages/` domain dan db |
| Frontend | [frontend.md](frontend.md) | `apps/web`, `apps/storefront`, `packages/ui` |
| QA | [qa.md](qa.md) | Acceptance test, test plan, checklist SEO/analytics QA |
| DevOps | [devops.md](devops.md) | `.github/workflows/`, Docker, Caddy, script deploy, runbook di `docs/deployment.md` |

Manusia (pemilik produk) memegang: approval merge untuk area wajib-review, keputusan OD, deploy production, dan semua secret.

## Alur serah-terima

```
PM: issue memenuhi DoR
  → Arsitek: kontrak (schema, API, event) bila belum ada → PR docs/kontrak
  → Backend + Frontend: implementasi di branch, PR kecil
  → QA: verifikasi terhadap kriteria penerimaan (independen dari pembuat)
  → Manusia: review area wajib + merge
  → DevOps: deploy staging otomatis; production hanya oleh manusia
```

Aturan:
- Agen yang menulis kode **tidak** menyatakan fiturnya lulus acceptance; itu tugas QA.
- Temuan ambigu atau bertentangan → issue `doc-defect` ke PM, bukan ditebak.
- Satu issue aktif per agen pada satu waktu, kecuali PM menetapkan lain.
