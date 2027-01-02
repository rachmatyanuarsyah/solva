/**
 * Markdown terbatas untuk isi konten (kontrak R1a `20` §3). Hasilnya pohon, bukan HTML: perender
 * membuat elemen sendiri, sehingga HTML mentah selalu tampil sebagai teks.
 */
export type Inline =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'strong'; readonly children: readonly Inline[] }
  | { readonly type: 'em'; readonly children: readonly Inline[] }
  | { readonly type: 'link'; readonly href: string; readonly children: readonly Inline[] }
  | { readonly type: 'image'; readonly assetId: string; readonly alt: string };

export type Block =
  | { readonly type: 'heading'; readonly level: 2 | 3; readonly children: readonly Inline[] }
  | { readonly type: 'paragraph'; readonly children: readonly Inline[] }
  | { readonly type: 'quote'; readonly children: readonly Inline[] }
  | {
      readonly type: 'list';
      readonly ordered: boolean;
      readonly items: readonly (readonly Inline[])[];
    };

/** Jendela pencarian penutup, agar penanda tanpa pasangan tidak membuat waktu kuadratik. */
const SPAN_MAX = 2_000;
const DEPTH_MAX = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `https:`, `mailto:`, `tel:`, atau path lokal. Selain itu `null`. */
export function safeHref(href: string): string | null {
  // Karakter kontrol dan spasi dibuang browser dari URL, sehingga dapat menyamarkan skema.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f]/.test(href)) return null;
  if (/^(https:\/\/|mailto:|tel:)/i.test(href)) return href;
  return /^\/(?![/\\])/.test(href) ? href : null;
}

function find(source: string, needle: string, from: number): number {
  const at = source.slice(from, from + SPAN_MAX).indexOf(needle);
  return at < 0 ? -1 : from + at;
}

/** Penutup yang berpasangan: `[a [b]]`, dan kurung di dalam alamat (mis. Wikipedia). */
function closing(source: string, from: number, opener: string, closer: string): number {
  let open = 0;
  for (let i = from; i < Math.min(source.length, from + SPAN_MAX); i += 1) {
    if (source[i] === opener) open += 1;
    else if (source[i] === closer) {
      if (open === 0) return i;
      open -= 1;
    }
  }
  return -1;
}

interface Bracket {
  readonly label: string;
  readonly target: string;
  readonly end: number;
}

/** `[label](target)` mulai di `[`. */
function bracket(source: string, open: number): Bracket | null {
  const close = closing(source, open + 1, '[', ']');
  if (close < 0 || source[close + 1] !== '(') return null;
  const end = closing(source, close + 2, '(', ')');
  if (end < 0) return null;
  return {
    label: source.slice(open + 1, close),
    target: source.slice(close + 2, end),
    end: end + 1,
  };
}

function parseInline(source: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const push = (node: Inline): void => {
    if (text !== '') out.push({ type: 'text', text });
    text = '';
    out.push(node);
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '!' && source[i + 1] === '[') {
      const b = bracket(source, i + 1);
      if (b !== null) {
        // Gambar beralamat luar atau tanpa teks alternatif dibuang seluruhnya.
        const id = b.target.startsWith('media:') ? b.target.slice(6) : '';
        if (UUID.test(id) && b.label.trim() !== '') {
          push({ type: 'image', assetId: id.toLowerCase(), alt: b.label.trim() });
        }
        i = b.end;
        continue;
      }
    }
    if (ch === '[' && depth < DEPTH_MAX) {
      const b = bracket(source, i);
      if (b !== null) {
        const href = safeHref(b.target);
        const children = parseInline(b.label, depth + 1);
        // Tautan tidak sah menyisakan labelnya saja.
        if (href === null) for (const child of children) push(child);
        else push({ type: 'link', href, children });
        i = b.end;
        continue;
      }
    }
    if (ch === '*' && depth < DEPTH_MAX) {
      const mark = source[i + 1] === '*' ? '**' : '*';
      const end = find(source, mark, i + mark.length);
      const inner = end < 0 ? '' : source.slice(i + mark.length, end);
      if (inner !== '' && inner.trim() === inner) {
        push({
          type: mark === '**' ? ('strong' as const) : ('em' as const),
          children: parseInline(inner, depth + 1),
        });
        i = end + mark.length;
        continue;
      }
      text += mark;
      i += mark.length;
      continue;
    }
    text += ch;
    i += 1;
  }
  if (text !== '') out.push({ type: 'text', text });
  return out;
}

const HEADING = /^(##|###) +([^ ][^]*)$/;
const BULLET = /^[-*] +([^ ][^]*)$/;
const NUMBER = /^\d{1,3}\. +([^ ][^]*)$/;
const QUOTE = /^> ?([^]*)$/;

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', children: parseInline(paragraph.join(' ')) });
    }
    paragraph = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] as string).trim();
    const heading = HEADING.exec(line);
    if (line === '') {
      flush();
    } else if (heading !== null) {
      flush();
      blocks.push({
        type: 'heading',
        level: heading[1] === '##' ? 2 : 3,
        children: parseInline(heading[2] as string),
      });
    } else if (BULLET.test(line) || NUMBER.test(line)) {
      flush();
      const ordered = NUMBER.test(line);
      const marker = ordered ? NUMBER : BULLET;
      const items: Inline[][] = [];
      for (; i < lines.length; i += 1) {
        const item = marker.exec((lines[i] as string).trim());
        if (item === null) break;
        items.push(parseInline(item[1] as string));
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    } else if (QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length; i += 1) {
        const q = QUOTE.exec((lines[i] as string).trim());
        if (q === null) break;
        quoted.push(q[1] as string);
      }
      blocks.push({ type: 'quote', children: parseInline(quoted.join(' ')) });
      continue;
    } else {
      paragraph.push(line);
    }
    i += 1;
  }
  flush();
  return blocks;
}

/** Semua id asset yang dirujuk `![alt](media:id)`. */
export function markdownImageIds(source: string): string[] {
  const ids = new Set<string>();
  const walk = (nodes: readonly Inline[]): void => {
    for (const n of nodes) {
      if (n.type === 'image') ids.add(n.assetId);
      else if (n.type !== 'text') walk(n.children);
    }
  };
  for (const b of parseMarkdown(source)) {
    if (b.type === 'list') for (const item of b.items) walk(item);
    else walk(b.children);
  }
  return [...ids];
}
