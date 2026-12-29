import { Link } from 'react-router';
import { formatPrice, mediaUrl } from './lib/format';
import type { CategoryRef, ProductCard } from './lib/types';

export function ProductGrid({
  products,
  cdnBaseUrl,
  headingLevel = 2,
}: {
  products: readonly ProductCard[];
  cdnBaseUrl: string;
  headingLevel?: 2 | 3;
}) {
  const H = headingLevel === 2 ? 'h2' : 'h3';
  const lcp = products.findIndex((p) => p.image !== null);
  return (
    <ul className="grid">
      {products.map((p, i) => (
        <li key={p.id} className="card">
          <Link to={`/produk/${p.slug}`} prefetch="intent">
            {p.image === null ? (
              <div className="media" aria-hidden="true" />
            ) : (
              <img
                className="media"
                src={mediaUrl(cdnBaseUrl, p.image.objectKey)}
                alt={p.image.altText}
                width={480}
                height={480}
                // Gambar pertama kandidat LCP di ponsel; lebih dari satu saling berebut jaringan.
                loading={i === lcp ? 'eager' : 'lazy'}
                decoding="async"
                {...(i === lcp ? { fetchpriority: 'high' } : {})}
              />
            )}
            <div className="body">
              <H>{p.name}</H>
              <div className="price">{formatPrice(p.price)}</div>
              {p.availability === 'OUT_OF_STOCK' && <div className="stock-out">Stok habis</div>}
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function Breadcrumb({ items }: { items: readonly { name: string; href?: string }[] }) {
  return (
    <nav aria-label="Breadcrumb" className="breadcrumb">
      {items.map((item, i) => (
        <span key={`${item.name}-${String(i)}`}>
          {i > 0 && ' / '}
          {item.href === undefined ? (
            <span aria-current="page">{item.name}</span>
          ) : (
            <a href={item.href}>{item.name}</a>
          )}
        </span>
      ))}
    </nav>
  );
}

export function CategoryChips({ categories }: { categories: readonly CategoryRef[] }) {
  if (categories.length === 0) return null;
  return (
    <nav aria-label="Kategori">
      <ul className="chips">
        {categories.map((c) => (
          <li key={c.id}>
            <Link to={`/kategori/${c.slug}`}>{c.name}</Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  href,
}: {
  page: number;
  pageSize: number;
  total: number;
  href: (n: number) => string;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return (
    <nav aria-label="Halaman" className="pager">
      {page > 1 && (
        <a href={href(page - 1)} rel="prev">
          ← Sebelumnya
        </a>
      )}
      <span>
        Halaman {page} dari {pages}
      </span>
      {page < pages && (
        <a href={href(page + 1)} rel="next">
          Berikutnya →
        </a>
      )}
    </nav>
  );
}
