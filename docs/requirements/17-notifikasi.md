# Kebutuhan 3.1.17 Notifikasi
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Notifikasi

#### 3.1.17 Notifikasi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-125 | Modul notifikasi: event → template → channel, idempotent, dengan log pengiriman | Must | R1a |
| FR-126 | Notifikasi email transaksional ke customer | Must | R1a |
| FR-127 | Notifikasi operasional ke admin | Must | R1a |
| FR-128 | Channel WhatsApp | Could | R3 |

- Notifikasi dipicu event outbox; worker merender template (Bahasa Indonesia, variabel dari snapshot) per storefront/company, lalu mengirim lewat channel. Idempotent per `(event_id, template_key, recipient)`; retry dengan backoff; status pengiriman tercatat.
- Hanya notifikasi transaksional di v1; pemasaran di luar scope.
- Domain pengirim wajib SPF, DKIM, dan DMARC. Provider email: Resend (OD-15, [integrations/email.md](../integrations/email.md)).

| Penerima | Notifikasi minimum |
|---|---|
| Customer | Order ditempatkan + instruksi bayar; pengingat `notifications.payment_reminder_hours_before` (default 3) jam sebelum batas waktu; bukti diterima; pembayaran dikonfirmasi; bukti ditolak (dengan alasan); order kedaluwarsa; late payment dipulihkan atau direfund; resi dikirim; pesanan diterima; status retur; refund dibayar |
| Admin/Finance | Bukti baru; SLA review terlampaui; rasio order kedaluwarsa melonjak; rekonsiliasi gagal; transfer in-transit menua; custom domain gagal verifikasi; sinkronisasi gagal [R3] |
