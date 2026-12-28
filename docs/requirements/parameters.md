# Registry Parameter Konfigurasi
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: parameter yang dapat dikonfigurasi tenant/company/storefront

### 3.3 Registry parameter konfigurasi

Hanya parameter berikut yang dapat dikonfigurasi. Field entitas (mis. `pricing_rules.min_margin_rate`, `price_lists.rounding_rule`) diatur di bagian masing-masing.

| Key | Scope | Default | Validasi | Rilis | Bagian |
|---|---|---|---|---|---|
| `tenant.offboarding_export_days` | Tenant | 30 | 7–180 | R1b | 3.1.1.4 |
| `platform.worker_concurrency_per_tenant` | Platform | 5 | 1–50 | R1b | 7.6 |
| `platform.trusted_proxy_cidrs` | Platform | Kosong (tidak ada proxy dipercaya) | Daftar IP/CIDR IPv4/IPv6 dipisah koma, `/0` ditolak; diset lewat env `TRUSTED_PROXY_CIDRS`; production wajib berisi alamat Caddy (server menolak start bila kosong) | R1a | ADR-0045 |
| `platform.deployment_env` | Platform | Kosong | `production`/`staging`/`development`/`test`; diset lewat env `DEPLOYMENT_ENV`; wajib bila `NODE_ENV=production` (server menolak start bila kosong) | R1a | 3.1.15.11, DEC-R1A-07 |
| `platform.accounting_allow_pre_signoff_test` | Platform | `false` | Boolean; diset lewat env `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST`; `true` hanya diterima bila `DEPLOYMENT_ENV` ∈ {`staging`, `development`, `test`} (server menolak start bila `true` di production) | R1a | 3.1.15.11, DEC-R1A-07 |
| `checkout.guest.enabled` | Storefront | `true` | Boolean | R1a | 3.1.3.4 |
| `checkout.guest.max_unpaid_orders` | Storefront | 2 | 1–10 | R1a | 3.1.3.4 |
| `checkout.guest.max_unpaid_orders_per_ip` | Storefront | 5 | 0–50 (0 = tanpa batas) | R1a | 3.1.3.4 |
| `checkout.guest.payment_deadline_hours` | Storefront | 6 | 1–24; ≤ `payments.manual_transfer.deadline_hours` | R1a | 3.1.3.4 |
| `checkout.guest.max_qty_per_sku` | Storefront | 10 | 0–999 (0 = tanpa batas) | R1a | 3.1.3.4 |
| `checkout.guest.captcha` | Storefront | `ADAPTIVE` | `OFF`, `ADAPTIVE`, `ALWAYS` | R1a | 3.1.3.4 |
| `checkout.customer.max_unpaid_orders` | Storefront | 3 | 1–20 | R1a | 3.1.3.4 |
| `fulfillment.warehouse_priority` | Storefront | Warehouse default company | Warehouse `PHYSICAL` sellable milik company | R1a | 3.1.10.2 |
| `payments.manual_transfer.deadline_hours` | Company | 24 | 1–168 | R1a | 3.1.8.3 |
| `payments.manual_transfer.review_sla_hours` | Company | 12 | 1–72 | R1a | 3.1.9.3 |
| `payments.manual_transfer.late_payment_window_days` | Company | 7 | 0–30 | R1a | 3.1.8.3 |
| `payments.manual_transfer.unique_code_mode` | Company | `NONE` | `NONE`, `ADD_1_999` | R1a (`ADD_1_999`: R1b, DEC-R1A-25) | 3.1.9.2 |
| `payments.manual_transfer.underpayment_tolerance` | Company | 0 | 0–10.000 (IDR) | R1b | 3.1.9.3 |
| `order.completion_days_after_delivery` | Company | 7 | 0–60 | R1a | 3.1.8.1 |
| `shipping.auto_deliver_days_after_booked` | Company | 7 | 2–30 | R1a | 3.1.10.3 |
| `returns.window_days` | Company | 7 | 0–90 | R1b | 3.1.11.2 |
| `returns.refund_shipping` | Company | `false` | Boolean | R1b | 3.1.11.4 |
| `notifications.payment_reminder_hours_before` | Company | 3 | 0–24 (0 = mati) | R1a | 3.1.17 |
| `tax.vat_rate` | Company | — | > 0; wajib sebelum aktivasi | R1b | 3.1.7.3 |
| `tax.vat_base_ratio` | Company | — | > 0 dan ≤ 1; wajib sebelum aktivasi | R1b | 3.1.7.3 |
| `tax.prices_include_tax` | Company | `true` | Boolean; perubahan memicu job konversi | R1b | 3.1.7.3 |
| `promotion.floor_policy` | Company | `CAP` | `CAP`, `ALLOW_FLAGGED` | R1b | 3.1.6 |
| `inventory.adjustment_requires_approval` | Company | `true` | Boolean | R1a | 3.1.12.1 |
| `inventory.reconciliation.schedule` | Company | Harian 01:00 waktu company | Interval ≤ 24 jam; cron `menit jam * * *` dengan jam berupa angka, daftar, atau `*/n` | R1a | 3.1.12.10 |
| `transfer.allow_partial_receipt` | Company | `true` | Boolean | R1b | 3.1.12.9 |
| `transfer.discrepancy_requires_approval` | Company | `true` | Boolean; approver ≠ pelapor kecuali 3.1.2.4 | R1b | 3.1.12.9 |
| `transfer.in_transit_aging_alert_days` | Company | 14 | 1–365 | R1b | 3.1.12.9 |
| `purchasing.over_receipt_tolerance_pct` | Company | 0 | 0–20 | R1a | 3.1.13.1 |
| `accounting.manual_journal_requires_approval` | Company | `true` | Boolean | R1a | 3.1.15.2 |
| `landed_cost.allocation_basis` | Company | `VALUE` | `VALUE`, `QUANTITY`, `WEIGHT`; dipakai untuk jenis biaya yang tidak ada di peta per jenis biaya | R2 | 3.1.14.9 |
| `landed_cost.allocation_basis_by_cost_type` | Company | Ongkos angkut pembelian → `WEIGHT`; bea masuk → `VALUE`; asuransi pengiriman → `VALUE` | Peta jenis biaya → `VALUE`/`QUANTITY`/`WEIGHT`; hanya untuk jenis di `landed_cost.capitalizable_cost_types` | R2 | 3.1.14.9 |
| `landed_cost.capitalizable_cost_types` | Company | Ongkos angkut pembelian, bea masuk, asuransi pengiriman | Subset jenis biaya sistem | R2 | 3.1.14.9 |
