/** Markdown terbatas → elemen React; tidak ada HTML mentah yang dipasang (kontrak R1a `20` §3). */
import type { ReactNode } from 'react';
import { parseMarkdown } from '@solva/shared/markdown';
import type { Inline } from '@solva/shared/markdown';
import { ProductImage } from './picture';
import type { Media } from './lib/types';

export function Markdown({
  source,
  images,
  cdnBaseUrl,
}: {
  readonly source: string;
  readonly images: Readonly<Record<string, Media>>;
  readonly cdnBaseUrl: string;
}) {
  const inline = (nodes: readonly Inline[]): ReactNode =>
    nodes.map((n, i) => {
      if (n.type === 'text') return n.text;
      if (n.type === 'strong') return <strong key={i}>{inline(n.children)}</strong>;
      if (n.type === 'em') return <em key={i}>{inline(n.children)}</em>;
      if (n.type === 'link') {
        return (
          <a
            key={i}
            href={n.href}
            {...(n.href.startsWith('/') ? {} : { rel: 'noopener noreferrer' })}
          >
            {inline(n.children)}
          </a>
        );
      }
      const media = images[n.assetId];
      // Belum siap atau dicabut: tidak tampil.
      if (media === undefined) return null;
      return (
        <ProductImage
          key={i}
          className="content-image"
          media={{ ...media, altText: n.alt }}
          cdnBaseUrl={cdnBaseUrl}
          box="article"
          fallbackSize={960}
        />
      );
    });
  return (
    <div className="content-body">
      {parseMarkdown(source).map((b, i) => {
        if (b.type === 'heading') {
          return b.level === 2 ? (
            <h2 key={i}>{inline(b.children)}</h2>
          ) : (
            <h3 key={i}>{inline(b.children)}</h3>
          );
        }
        if (b.type === 'quote') return <blockquote key={i}>{inline(b.children)}</blockquote>;
        if (b.type === 'paragraph') return <p key={i}>{inline(b.children)}</p>;
        const items = b.items.map((item, j) => <li key={j}>{inline(item)}</li>);
        return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
      })}
    </div>
  );
}
