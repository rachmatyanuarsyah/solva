/** Paginasi keyset (cursor) bersama: dipakai layar stok dan akuntansi. */
import { useCallback, useState } from 'react';

/** Tumpukan cursor: maju menyimpan cursor halaman berikutnya, mundur membuangnya. */
export function useCursorPager(resetKey: string): {
  readonly cursor: string | undefined;
  readonly page: number;
  readonly next: (cursor: string) => void;
  readonly prev: () => void;
} {
  const [state, setState] = useState<{ key: string; stack: readonly string[] }>({
    key: resetKey,
    stack: [],
  });
  // Filter berubah → tumpukan lama DIBUANG (bukan hanya diabaikan), supaya
  // kembali ke filter sebelumnya mulai lagi dari halaman 1 (review #103).
  if (state.key !== resetKey) setState({ key: resetKey, stack: [] });
  const stack = state.key === resetKey ? state.stack : [];
  const next = useCallback(
    (c: string) => setState({ key: resetKey, stack: [...stack, c] }),
    [resetKey, stack],
  );
  const prev = useCallback(
    () => setState({ key: resetKey, stack: stack.slice(0, -1) }),
    [resetKey, stack],
  );
  return { cursor: stack[stack.length - 1], page: stack.length + 1, next, prev };
}

export function Pager({
  page,
  nextCursor,
  onNext,
  onPrev,
}: {
  readonly page: number;
  readonly nextCursor: string | null | undefined;
  readonly onNext: (cursor: string) => void;
  readonly onPrev: () => void;
}): JSX.Element {
  return (
    <div className="row" style={{ justifyContent: 'flex-end' }}>
      <span className="small muted">Halaman {page}</span>
      <button type="button" className="btn btn-sm" onClick={onPrev} disabled={page === 1}>
        Sebelumnya
      </button>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => nextCursor && onNext(nextCursor)}
        disabled={!nextCursor}
      >
        Berikutnya
      </button>
    </div>
  );
}
