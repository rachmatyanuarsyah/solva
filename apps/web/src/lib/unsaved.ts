/** Perubahan yang belum disimpan: ditanyakan sebelum pindah menu atau menutup tab. */
import { useEffect } from 'react';

let unsaved = false;

export const confirmLeave = (): boolean =>
  !unsaved || window.confirm('Perubahan belum disimpan akan hilang. Lanjutkan?');

export function useUnsavedGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return undefined;
    unsaved = true;
    const warn = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => {
      unsaved = false;
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);
}
