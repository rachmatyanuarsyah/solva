# Analytics & Tracking
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: KPI, arsitektur tracking, kamus event, atribusi, privasi, QA

## 16. Analytics & Tracking

### 16.1 Tujuan dan KPI

Conversion rate (sesi → `purchase`), rasio order dibayar (`order_placed` → `purchase`), AOV, ROAS per kampanye, CAC, dan pendapatan per channel. ROAS **wajib** dihitung dari `purchase` server-side (ADR-022).

### 16.2 Arsitektur

- Browser: data layer `window.dataLayer` yang kompatibel dengan Google Tag Manager; tag pihak ketiga hanya aktif setelah consent.
- Server: worker mengirim event penting lewat GA4 Measurement Protocol, Meta Conversions API, dan TikTok Events API (modul `analytics.server_side`), idempotent per `(event_id, destination)`.
- **`purchase` hanya dikirim dari server** saat `payment.paid` (termasuk late payment yang dipulihkan). Halaman terima kasih mengirim `order_placed`, bukan `purchase`.
- `refund` dikirim dari server saat refund `PAID`.

### 16.3 Kamus event

Nama event platform iklan berubah dari waktu ke waktu dan **wajib dicek ke dokumentasi resmi** saat implementasi.

#### Penemuan produk

| Event internal | Pemicu | Parameter | GA4 | Meta | TikTok | Sumber | FR |
|---|---|---|---|---|---|---|---|
| `view_item_list` | Listing kategori/pencarian tampil | `items[]`, `item_list_id` | `view_item_list` | — | — | Browser | FR-136 |
| `view_item` | Halaman produk tampil | `items[]`, `value`, `currency` | `view_item` | `ViewContent` | `ViewContent` | Browser | FR-136 |
| `search` | Pencarian dijalankan | `search_term` | `search` | `Search` | `Search` | Browser | FR-136 |

#### Keranjang dan checkout

| Event internal | Pemicu | Parameter | GA4 | Meta | TikTok | Sumber | FR |
|---|---|---|---|---|---|---|---|
| `add_to_cart` | Item ditambahkan | `items[]`, `value`, `currency` | `add_to_cart` | `AddToCart` | `AddToCart` | Browser | FR-136 |
| `begin_checkout` | Checkout dibuka | `items[]`, `value`, `currency` | `begin_checkout` | `InitiateCheckout` | `InitiateCheckout` | Browser | FR-136 |
| `order_placed` | Order `PLACED` | `order_id`, `items[]`, `value`, `currency`, `payment_type` | `order_placed` (custom) | `AddPaymentInfo` | `AddPaymentInfo` | Browser | FR-136 |

#### Pembelian dan pasca-pembelian

| Event internal | Pemicu | Parameter | GA4 | Meta | TikTok | Sumber | FR |
|---|---|---|---|---|---|---|---|
| `purchase` | `payment.paid` | `transaction_id`=`order_id` (id order, bukan nomor pesanan), `items[]`, `value`, `tax`, `shipping`, `currency`, `coupon` | `purchase` | `Purchase` | Event pembelian selesai (cek nama resmi) | **Server** | FR-137 |
| `refund` | Refund `PAID` | `transaction_id`, `value` | `refund` | — | — | Server | FR-137 |

#### Akun

| Event internal | Pemicu | Parameter | GA4 | Meta | TikTok | Sumber | FR |
|---|---|---|---|---|---|---|---|
| `sign_up` | Akun customer terverifikasi | `method` | `sign_up` | `CompleteRegistration` | `CompleteRegistration` | Browser | FR-136 |

Aturan parameter: `item_id` = kode SKU; `value` = nilai barang setelah diskon termasuk PPN, **tanpa** ongkir dan kode unik; `currency` = `IDR`; `shipping` = ongkir titipan; `tax` = PPN.

Contoh payload di bawah untuk company non-PKP (`tax` = 0); untuk company PKP, `tax` diisi PPN dari `tax_point_entries`.

Contoh payload data layer:

```json
{ "event": "add_to_cart", "event_id": "atc:7f3c…", "ecommerce": { "currency": "IDR", "value": 116700,
  "items": [{ "item_id": "KOPI-250-ROB", "item_name": "Kopi 250 g Robusta", "price": 116700, "quantity": 1 }] } }
```

```json
{ "event_name": "purchase", "event_id": "purchase:01936f2a-7c1e-7b3a-9d44-5f0c2a9e1b77", "transaction_id": "01936f2a-7c1e-7b3a-9d44-5f0c2a9e1b77",
  "currency": "IDR", "value": 233400, "tax": 0, "shipping": 20000,
  "items": [{ "item_id": "KOPI-250-ROB", "item_name": "Kopi 250 g Robusta", "price": 116700, "quantity": 2 }] }
```

### 16.4 Deduplikasi dan atribusi

- `order_placed`, `purchase`, dan `refund` memiliki `event_id` deterministik (`order_placed:<order_id>`, `purchase:<order_id>`, `refund:<refund_id>`; `order_id` = id order, bukan nomor pesanan); event yang hanya dari browser memakai id acak (kontrak R1a `17` §4.2); event yang mungkin terkirim dari browser dan server memakai `event_id` yang sama.
- Saat checkout, order menyimpan atribusi di `order_attributions`: UTM, `gclid`, `fbclid`, `ttclid`, cookie `_fbp`, `_fbc`, `_ttp`, landing path, host perujuk, consent state, dan user agent, sebatas yang disetujui customer. Alamat IP tidak disimpan untuk analytics dan tidak dikirim (DEC-R1A-132). Event server-side memakai data ini untuk pencocokan.
- Order marketplace [R3] tidak terlacak pixel web dan dilaporkan terpisah per channel.

### 16.5 Privasi

- Banner consent sebelum tag analytics/iklan aktif; kategori: diperlukan, analytics, pemasaran. Consent Mode **basic** diterapkan untuk GA4: tag tidak dimuat dan event tidak dikirim sebelum ada persetujuan (DEC-R1A-126).
- Email dan telepon di-normalisasi lalu di-hash SHA-256 sebelum dikirim ke platform iklan; tidak ada PII mentah di parameter event.
- Event server-side untuk customer tanpa consent pemasaran tidak dikirim ke Meta/TikTok; GA4 mensyaratkan consent analytics.

### 16.6 Lingkungan dan QA

ID properti GA4 dan pixel terpisah untuk staging dan production, disimpan per storefront di `analytics_destinations`, dengan secret terenkripsi. QA lewat GA4 DebugView, Meta Test Events, dan mode uji TikTok; checklist: setiap event di 16.3 terlihat sekali dengan parameter lengkap, dan `purchase` tidak muncul untuk order yang belum dibayar.
