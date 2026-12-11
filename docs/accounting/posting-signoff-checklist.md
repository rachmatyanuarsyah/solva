# Checklist Pengesahan Internal dan Contoh Jurnal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: checklist pengesahan kebijakan posting, cakupan review akuntan, contoh jurnal

## Lampiran C — Checklist Pengesahan Internal dan Contoh Jurnal

Dipakai Owner/Finance untuk pengesahan internal (3.1.15.11) dan sebagai bahan review akuntan. Hasil checklist disimpan sebagai `company_policy_approvals.checklist_ref`.

### C.1 Checklist pengesahan internal

- [ ] Nama akun bank dan kas di COA sesuai rekening nyata; seluruh mapping purpose R1a terisi.
- [ ] Saya memahami dan menerima keputusan perlakuan berikut:
  - pendapatan dan HPP diakui saat barang diserahkan ke kurir/customer, bukan saat dibayar;
  - pembayaran sebelum pengiriman dicatat sebagai Uang Muka Pelanggan;
  - ongkir adalah titipan; selisih dengan tagihan kurir menjadi beban penjual atau surplus pendapatan lain-lain;
  - kode unik (bila dipakai) menjadi pendapatan lain-lain saat invoice pertama dan dikembalikan bila order batal;
  - selisih harga beli menjadi beban, tidak menyesuaikan nilai persediaan;
  - persediaan dinilai dengan rata-rata tertimbang per gudang, dihitung menurut urutan posting;
  - jurnal manual tidak dapat menyentuh akun kontrol; koreksi lewat dokumen.
- [ ] Contoh C.3 diuji di staging dan saldo akhir setiap akun sama dengan tabel.
- [ ] Saldo awal (bila ada) diimpor di staging; trial balance seimbang dan nilai Ekuitas Saldo Awal masuk akal.
- [ ] Seluruh test akuntansi R1a di 17.3 lulus pada build yang akan dirilis.
- [ ] Company berstatus non-PKP; modul `tax.vat` `DISABLED`.
- [ ] Jadwal review akuntan dicatat (paling lambat sebelum pemicu 3.1.15.11).

Penanda tangan, jabatan, tanggal, versi kebijakan, dan nomor build dicatat di `company_policy_approvals`.

### C.2 Cakupan review akuntan

Kebijakan posting 3.1.15.4, COA Lampiran B, perlakuan ongkir titipan dengan tarif flat (ADR-018), perilaku WAC pada posting cut-off (3.1.14.8), perlakuan selisih harga beli, saldo awal, dan contoh C.3. Hasil review (catatan, perubahan yang diminta, nama akuntan, tanggal) disimpan di `posting_policy_versions`. Perubahan yang diminta menghasilkan versi kebijakan baru.

### C.3 Contoh jurnal (company non-PKP, kode unik `NONE`, tarif flat)

Order 1 unit seharga Rp116.700 + ongkir flat Rp20.000 = Rp136.700. Average cost persediaan Rp70.000.

| Langkah | Debit | Kredit |
|---|---|---|
| 1. Pembayaran diverifikasi (P-01) | Bank 136.700 | Uang Muka Pelanggan 116.700; Titipan Ongkos Kirim 20.000 |
| 2. Handover — invoice (P-02) | Uang Muka Pelanggan 116.700 | Penjualan 116.700 |
| 3. Handover — HPP (P-03) | Harga Pokok Penjualan 70.000 | Persediaan Barang Dagang 70.000 |
| 4a. Tagihan kurir Rp18.000 (P-09, S-02) | Titipan Ongkos Kirim 18.000 | Utang Usaha 18.000 |
| 4b. Penutupan sisa titipan (P-15, S-06) | Titipan Ongkos Kirim 2.000 | Surplus Titipan Ongkos Kirim 2.000 |
| 5. Pembayaran kurir (P-10) | Utang Usaha 18.000 | Bank 18.000 |

Saldo akhir: Uang Muka Pelanggan 0; Titipan Ongkos Kirim 0; Utang Usaha 0; Bank +118.700; Persediaan −70.000; Penjualan 116.700; HPP 70.000; Surplus Titipan 2.000; laba Rp48.700.

**Variasi tagihan kurir Rp23.000** (menggantikan 4a–4b): Debit Titipan Ongkos Kirim 20.000 dan Beban Pengiriman Ditanggung Penjual 3.000; Kredit Utang Usaha 23.000.

**Variasi order dibatalkan sebelum resi dibuat** (menggantikan langkah 2–5): P-04 Debit Uang Muka Pelanggan 116.700 dan Titipan Ongkos Kirim 20.000; Kredit Utang Refund Pelanggan 136.700. P-07 saat refund dibayar: Debit Utang Refund Pelanggan 136.700; Kredit Bank 136.700. Semua akun kontrol kembali 0.

**Variasi kode unik `ADD_1_999`** (kode 437, customer mentransfer Rp137.137): P-01 Debit Bank 137.137; Kredit Uang Muka Pelanggan 116.700, Titipan Ongkos Kirim 20.000, Penampung Kode Unik 437. Saat invoice pertama: Debit Penampung Kode Unik 437; Kredit Pendapatan Kode Unik 437.
