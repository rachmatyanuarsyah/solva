import { data as status } from 'react-router';
import { Pager } from '../components';
import { formatDate } from '../lib/format';
import { pageParam, unwrap } from '../lib/load';
import { seoMeta } from '../lib/seo';
import { ProductImage } from '../picture';
import type { ContentCard } from '../lib/types';
import type { Route } from './+types/blog';

export async function loader({ context, request }: Route.LoaderArgs) {
  const list = unwrap(
    await context.api.call<{
      articles: ContentCard[];
      total: number;
      page: number;
      pageSize: number;
    }>(context.host, 'content.articles', { page: pageParam(new URL(request.url)) }),
  );
  if (list.page > 1 && list.articles.length === 0) throw status(null, { status: 404 });
  return {
    ...list,
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
  };
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  return seoMeta({
    title: `Blog | ${data.name}`,
    origin: data.origin,
    canonicalPath: '/blog',
  });
}

export default function Blog({ loaderData }: Route.ComponentProps) {
  const { articles, cdnBaseUrl } = loaderData;
  const lcp = articles.findIndex((a) => a.cover !== null);
  return (
    <div className="content">
      <h1>Blog</h1>
      {articles.length === 0 ? (
        <p>Belum ada artikel.</p>
      ) : (
        <ul className="content-list">
          {articles.map((a, i) => (
            <li key={a.slug}>
              {a.cover !== null && (
                <ProductImage
                  className="content-image"
                  media={a.cover}
                  cdnBaseUrl={cdnBaseUrl}
                  box="article"
                  fallbackSize={960}
                  eager={i === lcp}
                  priority={i === lcp}
                />
              )}
              <h2>
                <a href={`/blog/${a.slug}`}>{a.title}</a>
              </h2>
              <p className="content-meta">
                {[formatDate(a.publishedAt), a.categoryLabel].filter((x) => x !== null).join(' · ')}
              </p>
              {a.summary !== null && <p>{a.summary}</p>}
            </li>
          ))}
        </ul>
      )}
      <Pager
        page={loaderData.page}
        pageSize={loaderData.pageSize}
        total={loaderData.total}
        href={(n) => `/blog?page=${String(n)}`}
      />
    </div>
  );
}
