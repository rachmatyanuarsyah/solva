# Kontrak Event R0

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: 7.7.1 (envelope), 7.7.2 (pengiriman), 7.7.3 (katalog), 7.7.5 (event inventory), 9.8 (outbox).
> Status: **FINAL** (2026-12-13, N01). Implementasi: R0-14. DEF-11 dikunci di ADR-0037, DEF-13 di ADR-0038. Register status: `10-status-kontrak.md`.

## 1. Envelope — satu format, tanpa pengecualian

```json
{
  "event_id": "0193a1b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b",
  "event_type": "module.state_changed",
  "event_version": 1,
  "tenant_id": "0193a1b2-...",
  "company_id": "0193a1b2-..." ,
  "occurred_at": "2026-12-11T13:45:02.113Z",
  "recorded_at": "2026-12-11T13:45:02.187Z",
  "correlation_id": "0193a1b2-...",
  "causation_id": "0193a1b2-...",
  "source_type": "module_settings",
  "source_id": "0193a1b2-...",
  "payload": {}
}
```

| Field | Tipe | Aturan |
|---|---|---|
| `event_id` | uuid v7 | = `outbox_events.id`. Dibuat saat insert, bukan saat publish |
| `event_type` | string | `<domain>.<past_tense_verb>`, snake_case setelah titik |
| `event_version` | smallint | Mulai 1. Naik hanya bila payload berubah **tidak kompatibel** |
| `tenant_id` | uuid | Wajib. Tidak ada event lintas tenant |
| `company_id` | uuid \| null | Null hanya untuk event tenant-level (membership, role) |
| `occurred_at` | ISO-8601 UTC | Waktu domain terjadi (dalam transaksi) |
| `recorded_at` | ISO-8601 UTC | Waktu insert outbox. Selalu ≥ `occurred_at` |
| `correlation_id` | uuid | Satu rantai request. Diteruskan ke semua event turunan |
| `causation_id` | uuid \| null | `event_id` yang menyebabkan event ini. Null untuk event akar |
| `source_type` | string | Nama tabel/agregat: `module_settings`, `config_parameters`, `tenants`, … |
| `source_id` | uuid | PK baris sumber |
| `payload` | object | Minimum yang dibutuhkan consumer. **Tanpa** secret, tanpa PII berlebih |

**Larangan pada payload** (7.7.1): tidak ada password, hash, token, recovery code, kredensial integrasi, nomor rekening penuh, atau snapshot baris utuh. Bila consumer butuh detail, ia membaca lewat application service dengan konteksnya sendiri — bukan dari event.

## 2. Pengiriman (7.7.2)

| Aspek | Kontrak |
|---|---|
| Jaminan | **At-least-once**. Tidak ada exactly-once |
| Penulisan | Dalam transaksi yang sama dengan perubahan domain. Tidak ada outbox di luar transaksi |
| Consumer | Wajib idempotent, mencatat `(consumer, event_id)` di `inbox_processed_events` |
| Retry | Exponential backoff + jitter. Basis 5 detik, faktor 2, maksimum 5 menit, maksimum 12 percobaan |
| Dead-letter | Setelah 12 percobaan → `status='DEAD_LETTER'`, alert |
| Replay | Manual, butuh permission `platform.event.replay`, diaudit |
| Kegagalan consumer | **Tidak** membatalkan transaksi sumber. Event tetap `PUBLISHED` |
| Urutan | Tidak dijamin lintas agregat. Untuk satu agregat, `occurred_at` + `event_id` memberi urutan yang bisa dipakai |

**Konsekuensi yang harus diterima:** consumer bisa menerima event yang sama dua kali, dan bisa menerima event `B` sebelum `A` untuk agregat berbeda. Setiap consumer yang peduli urutan wajib menyimpan versi/`occurred_at` terakhir yang diproses dan mengabaikan yang lebih lama.

## 3. Katalog event R0

Hanya event yang bisa diterbitkan R0. Event commerce (order, payment, inventory, journal) menunggu rilisnya.

| Event | Kapan | `company_id` | Payload minimum |
|---|---|---|---|
| `tenant.provisioned` | Provisioning tenant selesai (commit) | null | `{ tenantId, slug, planCode, companyIds[] }` |
| `company.provisioned` | Provisioning company selesai | company | `{ companyId, storefrontId, primaryDomain, documentSequenceTypes[] }` |
| `tenant.status_changed` | Status tenant berubah | null | `{ tenantId, from, to, reason? }` |
| `module.state_changed` | `modules.setState` berhasil | company \| null | `{ moduleKey, from, to, scope }` |
| `config.parameter_changed` | `config.setParameter` berhasil | company \| null | `{ parameterKey, from, to, version, scope }` |
| `storefront_domain.status_changed` | Status domain berubah | company | `{ domainId, domain, from, to }` |
| `membership.changed` | Membership tenant/company dibuat/diubah/dicabut | company \| null | `{ membershipType, membershipId, userId, from, to }` |
| `role.assignment_changed` | Role assignment diberikan/dicabut | company \| null | `{ assignmentId, userId, roleId, scopeType, scopeId, action }` |
| `auth.mfa.enrolled` | Enrolment MFA berhasil | null | `{ userId, recoveryCodeCount }` |
| `auth.recovery_code.used` | Recovery code dipakai | null | `{ userId, remainingCodes }` |
| `auth.session.revoked` | Session dicabut | null | `{ sessionId, userId, reason }` |
| `audit.export_requested` | (R1a) | company | — |

**Catatan penting:** `auth.recovery_code.used` sengaja diterbitkan. Ini sinyal keamanan — pemakaian recovery code adalah peristiwa yang harus terlihat di audit dan bisa memicu notifikasi ke Owner. Payload-nya **tidak** memuat kode itu sendiri.

## 4. Event yang sengaja TIDAK dibuat di R0

| Event | Alasan |
|---|---|
| `tenant.created` | Provisioning adalah satu operasi; `tenant.provisioned` cukup. Dua event akan membuat consumer harus menangani state setengah jadi |
| `user.created` | User dibuat sebagai bagian provisioning; `membership.changed` sudah membawa `userId` |
| `session.created` | Volume tinggi, nilai rendah untuk consumer. Audit log sudah mencatat login |
| `config.parameter_read` | Bukan perubahan state |

## 5. Kontrak consumer (template)

```ts
// packages/domain/events/consumer.ts — kontrak
export interface EventConsumer<T extends EventPayload = EventPayload> {
  readonly name: string;              // unik; dipakai sebagai `consumer` di inbox
  readonly eventTypes: readonly string[];
  handle(event: Envelope<T>, ctx: ConsumerContext): Promise<void>;
}

export interface ConsumerContext {
  /** Transaksi baru, terpisah dari transaksi sumber. */
  tx: Transaction;
  /** Sudah di-set dari envelope, bukan dari payload. */
  tenantId: string;
  companyId: string | null;
  correlationId: string;
}
```

Aturan implementasi consumer:

1. `INSERT INTO inbox_processed_events (consumer, event_id, tenant_id) ON CONFLICT DO NOTHING` sebagai **langkah pertama** dalam transaksi consumer. Bila tidak ada baris kembali → sudah diproses, `return` tanpa efek.
2. `SET LOCAL app.tenant_id/app.company_id` dari **envelope**, bukan dari payload.
3. Tidak ada panggilan provider eksternal di dalam transaksi consumer. Provider dipanggil setelah commit, dengan status pengiriman dicatat terpisah.
4. Kegagalan → lempar error; relay akan retry. Jangan menelan error.

## 6. Worker: validasi pasangan tenant/company (kriteria [K] ketiga)

Worker menerima job dengan `{ tenantId, companyId }` di payload. Sebelum menyentuh data:

```
1. tenant ada dan status ACTIVE            → selain itu: tolak job, catat SKIPPED
2. company (bila ada) milik tenant itu     → selain itu: tolak job, alert
3. SET LOCAL app.tenant_id/app.company_id
4. jalankan handler
```

Job yang ditolak **tidak** di-retry (pasangan yang salah tidak akan menjadi benar dengan menunggu). Ia dicatat di `job_runs` dengan `status='SKIPPED'` dan `detail.reason`.

## 7. Uji (R0-17)

| ID | Uji |
|---|---|
| E-01 | Outbox ditulis dalam transaksi yang sama: rollback transaksi domain → tidak ada baris outbox |
| E-02 | Consumer menerima event yang sama dua kali → efek satu kali |
| E-03 | Consumer gagal → event tetap `PUBLISHED`, transaksi sumber tidak terpengaruh |
| E-04 | Setelah 12 percobaan gagal → `DEAD_LETTER` + alert |
| E-05 | Worker menolak job dengan `companyId` milik tenant lain |
| E-06 | Payload event tidak memuat field terlarang (uji skema per `event_type`) |
| E-07 | `recorded_at >= occurred_at` untuk semua event |

## 8. Ambiguitas

| ID | Temuan | Status |
|---|---|---|
| DEF-11 | 7.7.3 mencantumkan `tenant.provisioned` dan `company.provisioned` tetapi tidak menetapkan apakah keduanya dalam satu transaksi | **TERTUTUP — ADR-0037.** Satu transaksi, dua event, `company.provisioned` ber-`causation_id` = `tenant.provisioned` |
| DEF-12 | Tidak ada kebijakan retensi `outbox_events` dan `inbox_processed_events` | **MASIH TERBUKA** — butuh keputusan PM/Owner. Usul: outbox `PUBLISHED` 30 hari; inbox 30 hari |
| DEF-13 | 7.7.2 menyebut "replay manual memerlukan permission" tanpa menamainya | **TERTUTUP — ADR-0038.** Permission `platform.event.replay`, scope `PLATFORM`, hanya Platform Super Admin |
