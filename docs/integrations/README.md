# Integrasi Eksternal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: kontrak adapter dan daftar integrasi

### 11.1 Kontrak adapter

Setiap adapter wajib mendefinisikan: capability matrix; lifecycle autentikasi (refresh, revoke, rotasi secret); mapping DTO berversi terpisah dari domain; timeout dan klasifikasi error retryable/non-retryable dengan backoff + jitter; penanganan rate limit dan `Retry-After`; paginasi; verifikasi signature webhook, proteksi replay, idempotency; correlation ID dan log yang di-redact; rekonsiliasi data hilang/terlambat; sandbox, contract test, dan status kesehatan.

Kemampuan provider tidak boleh diasumsikan sama antar-plan atau versi. Semua endpoint, nama event, batas, dan format **wajib dicek ke dokumentasi resmi saat implementasi**; blueprint ini tidak menetapkan angka provider.

### 11.2 Daftar integrasi

Pemeriksaan GA4, Meta, dan TikTok di staging: [qa-analytics.md](qa-analytics.md).

| Integrasi | Rilis |
|---|---|
| [Provider email transaksional — Resend (OD-15)](email.md) | R1a |
| [GA4 Measurement Protocol](ga4-measurement-protocol.md) | R1a |
| [Meta Conversions API](meta-conversions-api.md) | R1a |
| [TikTok Events API](tiktok-events-api.md) | R1a |
| [Ekspor data faktur DJP](djp-ekspor-faktur.md) | R1b |
| [RajaOngkir](rajaongkir.md) | R3 |
| [Payment gateway](payment-gateway.md) | R3, sebelum SaaS GA (OD-20) |
| [Accurate Online / Mekari Jurnal](accurate-mekari.md) | Accurate R3; Mekari sebelum SaaS GA (OD-21) |
| [Marketplace pertama — Shopee](marketplace.md) | R3 |
| [WhatsApp](whatsapp.md) | R3 |
