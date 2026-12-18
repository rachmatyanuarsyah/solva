/**
 * Zona waktu company aktif (design-system §14.1: tanggal di zona waktu company).
 * `null` bila tidak diketahui — layar menolak menampilkan/menulis waktu
 * daripada diam-diam memakai zona lain. Layar induk (Katalog, Price list)
 * berhenti bila `null`; komponen anak boleh mengandalkan nilainya ada.
 */
import { useSession } from './session.js';

export function useCompanyTimeZone(): string | null {
  const { me } = useSession();
  const tz = me?.companies.find((c) => c.id === me.activeCompanyId)?.timezone;
  return typeof tz === 'string' && tz !== '' ? tz : null;
}
