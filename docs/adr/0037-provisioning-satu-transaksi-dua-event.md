# ADR-0037: `tenant.provisioned` dan `company.provisioned` diterbitkan dalam satu transaksi

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0037

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02), menutup DEF-11.

## Konteks

7.7.3 mencantumkan `tenant.provisioned` dan `company.provisioned`. 3.1.1.5 menyebut provisioning company sebagai bagian dari provisioning tenant. Bila dua transaksi, consumer bisa melihat tenant tanpa company. Bila satu transaksi, dua event terbit bersamaan dan urutannya tidak dijamin.

## Keputusan

**Satu transaksi, dua event.** Keduanya ditulis ke `outbox_events` di transaksi provisioning yang sama, dengan kaitan sebab-akibat eksplisit:

```
company.provisioned.causation_id = tenant.provisioned.event_id
```

Consumer yang butuh keduanya **menunggu `company.provisioned`**, bukan `tenant.provisioned`. `tenant.provisioned` adalah sinyal "tenant ada", bukan "tenant siap dipakai".

## Alternatif yang ditolak

- **Dua transaksi berurutan.** Ditolak: jendela antara keduanya memperlihatkan tenant tanpa company — state yang tidak sah menurut 3.1.1.5, dan consumer yang membacanya akan membangun state turunan yang salah.
- **Satu event gabungan.** Ditolak: mengubah katalog event 7.7.3, dan memaksa consumer yang hanya peduli tenant ikut memproses data company.

## Konsekuensi

- Urutan pengiriman dua event tidak dijamin (at-least-once, tanpa ordering global). Karena itu consumer **wajib** memakai `company.provisioned` sebagai pemicu, dan wajib idempoten.
- Provisioning yang gagal di tengah tidak menerbitkan event apa pun — outbox ikut rollback.
- `causation_id` wajib diisi; event tanpa `causation_id` ditolak oleh kontrak consumer.

## Rujukan

Blueprint 3.1.1.5, 7.7.2, 7.7.3 · `docs/contracts/r0/04-kontrak-event.md` · DEF-11
