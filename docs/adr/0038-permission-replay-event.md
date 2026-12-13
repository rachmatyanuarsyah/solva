# ADR-0038: Permission replay event bernama `platform.event.replay`

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0038

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02), menutup DEF-13.

## Konteks

7.7.2 menyebut "replay manual memerlukan permission dan diaudit" tanpa menamainya. Tanpa nama baku, matriks permission tidak bisa memuatnya dan implementasi akan mengarang nama sendiri.

## Keputusan

Permission bernama **`platform.event.replay`**, scope `PLATFORM`, hanya dimiliki **Platform Super Admin**. Setiap pemakaiannya wajib menulis `audit_logs` dengan `actor_id`, `event_id` yang di-replay, dan alasan.

## Alternatif yang ditolak

- **`event.replay` tanpa prefix platform.** Ditolak: replay adalah operasi lintas tenant; nama tanpa prefix menyiratkan scope tenant dan akan salah dimasukkan ke role tenant.
- **Membiarkan replay tanpa permission, cukup audit.** Ditolak: audit bersifat setelah-kejadian; replay yang salah bisa menggandakan efek bisnis sebelum ada yang membacanya.

## Konsekuensi

- `platform.event.replay` masuk `05-matriks-permission.md` dan tidak boleh diberikan ke role tenant mana pun.
- Replay wajib idempoten di sisi consumer (at-least-once); permission ini tidak mengubah jaminan pengiriman.
- `DEAD_LETTER` yang di-replay tetap disimpan sampai diputuskan manual (lihat DEF-12, masih terbuka).

## Rujukan

Blueprint 7.7.2 · `docs/contracts/r0/05-matriks-permission.md` · DEF-13
