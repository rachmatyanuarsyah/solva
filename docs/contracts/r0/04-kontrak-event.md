# Kontrak Event

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: 7.7.1 (envelope), 7.7.2 (jaminan), 7.7.3 (katalog), 12.2 (audit).
> Status: **FINAL** (2026-12-13, N01). Implementasi: R0-14. Amandemen E-07 dikunci di ADR-0040 §4.

## 1. Prinsip

Event adalah **fakta yang sudah terjadi**, bukan perintah. Nama event memakai bentuk lampau (`order.confirmed`, bukan `confirm.order`). Consumer tidak "menyuruh" apa pun; ia bereaksi.

## 2. Envelope §7.7.1

Satu envelope untuk semua event. Tidak ada field khusus per event di tingkat atas — semuanya di `payload`.

```json
{
  "event_id": "uuid",
  "event_name": "order.confirmed",
  "event_version": 1,
  "occurred_at": "2026-12-13T03:05:17.000Z",
  "recorded_at": "2026-12-13T03:05:17.412Z",
  "tenant_id": "uuid",
  "company_id": "uuid | null",
  "actor": { "type": "USER | SYSTEM | PLATFORM", "id": "uuid | null" },
  "correlation_id": "uuid",
  "causation_id": "uuid | null",
  "idempotency_key": "string | null",
  "payload": { }
}
```

| Field | Wajib | Arti |
|---|---|---|
| `event_id` | Ya | Identitas unik event; dipakai consumer untuk dedup |
| `event_name` | Ya | Harus ada di katalog §7.3 |
| `event_version` | Ya | Versi skema payload |
| `occurred_at` | Ya | Saat fakta terjadi (waktu domain) |
| `recorded_at` | Ya | Saat event ditulis ke outbox |
| `tenant_id` | Ya | Isolasi |
| `company_id` | Boleh `null` | `null` untuk event tenant-level |
| `actor` | Ya | Siapa/apa yang menyebabkan |
| `correlation_id` | Ya | Sama dengan request asal; melacak satu alur HTTP→consumer |
| `causation_id` | Boleh `null` | `event_id` penyebab langsung |
| `idempotency_key` | Boleh `null` | Untuk event yang berasal dari mutation ber-idempotency |
| `payload` | Ya | Data spesifik event |

## 3. Jaminan pengiriman

**At-least-once.** Event yang sama bisa datang lebih dari sekali. Konsekuensi yang mengikat:

1. **Setiap consumer wajib idempoten.** Dedup memakai `event_id` lewat `inbox_processed_events` (unique `(consumer, event_id)`).
2. **Consumer tidak boleh mengandalkan urutan.** Outbox tidak menjamin urutan antar-event. Bila urutan penting, consumer memeriksa prasyaratnya sendiri.
3. **Tidak ada exactly-once.** Jangan merancang seolah ada.

## 4. Kontrak consumer

| Kewajiban | Cara |
|---|---|
| Idempoten | `INSERT ... ON CONFLICT DO NOTHING` ke `inbox_processed_events` sebelum efek samping |
| Tidak memblokir pengirim | Consumer berjalan di worker, bukan di transaksi HTTP |
| Gagal dengan aman | Retry dengan backoff; setelah batas, ke dead-letter + alert |
| Tidak memanggil provider di dalam transaksi | Provider dipanggil setelah commit (ADR-032) |

## 5. Transaksional outbox

Event ditulis ke `outbox_events` **dalam transaksi yang sama** dengan perubahan state. Tidak ada dual-write ke broker. Poller membaca `status = 'PENDING'` dan menerbitkan; setelah sukses, `status = 'PUBLISHED'`.

## 6. Katalog event R0 (tertutup)

| Event | Payload inti | Penerbit |
|---|---|---|
| `tenant.provisioned` | `tenant_id`, `name` | Provisioning |
| `company.provisioned` | `tenant_id`, `company_id`, `name` | Provisioning |
| `membership.created` | `membership_id`, `user_id`, `role_ids` | RBAC |
| `membership.removed` | `membership_id`, `user_id` | RBAC |
| `role.created` | `role_id`, `permission_keys` | RBAC |
| `role.updated` | `role_id`, `changed` | RBAC |
| `module.enabled` | `module_key` | Module |
| `module.disabled` | `module_key` | Module |
| `config.changed` | `key`, `old`, `new` | Config |
| `session.revoked` | `session_id`, `reason` | Auth |

**Katalog ini tertutup.** Nama event di luar daftar ini tidak boleh diterbitkan. Event baru = perubahan kontrak lewat PR + ADR.

## 7. Invariant event

| ID | Invariant | Uji |
|---|---|---|
| E-01 | `event_id` unik | Insert duplikat → gagal PK |
| E-02 | `event_name` ada di katalog | Insert nama asing → ditolak lint/constraint |
| E-03 | `correlation_id` sama dengan request asal | Bandingkan dengan log HTTP |
| E-04 | `tenant_id` selalu terisi | `NOT NULL` |
| E-05 | `payload` valid terhadap skema versi | Validasi JSON Schema |
| E-06 | Consumer idempoten | Kirim event dua kali → efek satu kali |
| E-07 | `recorded_at >= occurred_at` untuk semua event |

**Penegak (ADR-0040 §4):** E-07 bukan hanya invariant uji — ia ditegakkan `CHECK (recorded_at >= occurred_at)` pada `outbox_events` (dan `inbox_processed_events` bila memiliki kedua kolom). DDL di `09-sql-mentah-migration-0001.md` §7.2. Uji E-07 wajib membuktikan insert dengan `recorded_at < occurred_at` **gagal di level DB** (SQLSTATE 23514), bukan hanya tertangkap kode aplikasi; `recorded_at = occurred_at` harus **berhasil** (batas inklusif).

## 8. Ambiguitas

| ID | Temuan | Usulan |
|---|---|---|
| DEF-11 | Apakah `tenant.provisioned` dan `company.provisioned` diterbitkan dalam satu transaksi | **DIPUTUSKAN: ya, satu transaksi, dua event**; `company.provisioned.causation_id = tenant.provisioned.event_id`. Dikunci di ADR-0037 |
| DEF-13 | Permission untuk replay event manual | **DIPUTUSKAN: `platform.event.replay`, Platform Super Admin saja**, diaudit. Dikunci di ADR-0038 |
