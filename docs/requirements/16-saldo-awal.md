# Kebutuhan 3.1.16 Saldo Awal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Saldo Awal

#### 3.1.16 Saldo Awal

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-121 | Dokumen saldo awal per company (stok, AP, GRNI, deposit customer, kas/bank, akun neraca lain) | Must | R1a |
| FR-122 | Impor CSV dengan template per jenis baris | Must | R1a |
| FR-123 | Posting sekali ke tanggal cut-over terhadap `OPENING_BALANCE_EQUITY` | Must | R1a |
| FR-124 | Validasi, pratinjau, dan laporan saldo awal | Must | R1a |

- Dokumen `opening_balances`: `DRAFT → VALIDATED → APPROVED → POSTED`; maksimal satu `POSTED` per company.
- `cut_over_date`: tanggal saldo awal. Posting hanya diizinkan bila company **belum memiliki transaksi operasional** (receipt pembayaran, movement, jurnal `SYSTEM` selain saldo awal). Periode tanggal cut-over wajib `OPEN`.
- Jenis baris:

| Jenis | Isi | Efek |
|---|---|---|
| `STOCK` | Warehouse `PHYSICAL`, SKU, lot [R2], qty, unit cost | Movement `OPENING_IN` + cost ledger; Dr `INVENTORY` |
| `AP_OPEN` | Supplier, nomor bill lama, tanggal, jatuh tempo, sisa | Bill bertipe `OPENING` (tanpa match PO); Cr `ACCOUNTS_PAYABLE` |
| `GRNI_OPEN` | Supplier, referensi penerimaan, nilai | Cr `GRNI`; ditutup oleh bill [R1b] |
| `CUSTOMER_DEPOSIT` | Order yang sudah dibayar di sistem lama tetapi belum dikirim | Order `MANUAL` dibuat dengan metode bayar `OPENING_DEPOSIT` dan langsung `CONFIRMED`; Cr `CUSTOMER_DEPOSIT` untuk porsi barang dan `SHIPPING_PASS_THROUGH` untuk porsi ongkir (DEC-R1A-79). Order diketik lebih dulu lewat form order manual (DEC-R1A-78) |
| `CASH_BANK` | `cash_bank_account`, saldo | Dr/Cr `BANK` |
| `OTHER` | Akun neraca **non-control**, saldo | Dr/Cr akun tersebut |

- Selisih total debit dan kredit diposting ke `OPENING_BALANCE_EQUITY` (P-16).
- Validasi sebelum approval: SKU, warehouse, supplier, dan akun ada; qty > 0; unit cost ≥ 0; akun `OTHER` bukan control account; ringkasan nilai per jenis.
- Posting melalui satu transaksi posting (3.1.12.4) dan memerlukan maker-checker: penyetuju berbeda dari pembuat (DEC-R1A-81).
- Setelah `POSTED`, koreksi hanya lewat dokumen biasa (adjustment, void bill). Pembalikan seluruh dokumen hanya diizinkan bila belum ada transaksi operasional.
- Template CSV per jenis baris disediakan di UI, dengan contoh dan validasi baris yang menunjukkan nomor baris yang salah.
