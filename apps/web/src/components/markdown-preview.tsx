/** Pratinjau Markdown terbatas: elemen dibuat dari pohon parser, tanpa HTML mentah. */
import type { ReactNode } from 'react';
import { parseMarkdown } from '@solva/shared/markdown';
import type { Inline } from '@solva/shared/markdown';

export function MarkdownPreview({
  source,
  imageUrl,
}: {
  readonly source: string;
  readonly imageUrl: (assetId: string) => string | null;
}): JSX.Element {
  const inline = (nodes: readonly Inline[]): ReactNode =>
    nodes.map((n, i) => {
      if (n.type === 'text') return n.text;
      if (n.type === 'strong') return <strong key={i}>{inline(n.children)}</strong>;
      if (n.type === 'em') return <em key={i}>{inline(n.children)}</em>;
      if (n.type === 'link') {
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">
            {inline(n.children)}
          </a>
        );
      }
      const url = imageUrl(n.assetId);
      return url === null ? (
        <span key={i} className="muted">{`[gambar: ${n.alt}]`}</span>
      ) : (
        <img key={i} src={url} alt={n.alt} style={{ maxWidth: '100%', height: 'auto' }} />
      );
    });
  return (
    <div className="stack-sm" style={{ overflowWrap: 'anywhere' }}>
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
