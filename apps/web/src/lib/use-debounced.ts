import { useEffect, useState } from 'react';

/** Nilai setelah berhenti berubah `ms`; menahan permintaan per ketikan. */
export function useDebounced(value: string, ms = 300): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}
