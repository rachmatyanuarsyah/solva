/** Bagian bersama layar Pembelian (SCR-023, kontrak R1a `13` §9). */
import { useEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { PURCHASING_STALE_REASONS } from '../lib/contracts-purchasing.js';
import { fieldErrorsOf, isApiError } from '../lib/errors.js';

const reasonOf = (error: unknown): unknown =>
  isApiError(error) ? error.details?.['reason'] : undefined;

/** Panggil `onStale` sekali untuk setiap galat versi. */
export function useStale(error: unknown, onStale: () => void): void {
  const latest = useRef(onStale);
  latest.current = onStale;
  useEffect(() => {
    if (PURCHASING_STALE_REASONS.has(reasonOf(error))) latest.current();
  }, [error]);
}

/** Judul kartu yang muncul di bawah daftar: fokus pindah ke sana saat dibuka. */
export function useHeadingFocus(): RefObject<HTMLHeadingElement> {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return heading;
}

/** Panel yang menggantikan tombol pembukanya; menerima fokus supaya keyboard tidak tersesat. */
export function FocusPanel({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div role="group" aria-label={label} tabIndex={-1} ref={box}>
      {children}
    </div>
  );
}

/** Pesan `fieldErrors` untuk isian yang bukan satu kontrol (pemilih SKU). */
export function FieldMessages({
  error,
  name,
}: {
  readonly error: unknown;
  readonly name: string;
}): JSX.Element | null {
  const messages = fieldErrorsOf(error)[name] ?? [];
  if (messages.length === 0) return null;
  return (
    <>
      {messages.map((m) => (
        <p className="field-error" key={m}>
          {m}
        </p>
      ))}
    </>
  );
}

export function Notice({ text }: { readonly text: string }): JSX.Element {
  return (
    <p role="status" className="small" hidden={text === ''}>
      {text}
    </p>
  );
}

/** Ganti kunci idempotency hanya bila isiannya berbeda dari percobaan terakhir. */
export function useKeyPerInput(resetKey: () => void): (input: string) => void {
  const last = useRef<string | null>(null);
  return (input) => {
    if (last.current !== null && last.current !== input) resetKey();
    last.current = input;
  };
}
