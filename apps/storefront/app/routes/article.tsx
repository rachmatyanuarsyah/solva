import { Breadcrumb } from '../components';
import { contentMeta, loadContent } from '../lib/content';
import { formatDate } from '../lib/format';
import { Markdown } from '../markdown';
import { ProductImage } from '../picture';
import type { Route } from './+types/article';

export function loader({ context, params }: Route.LoaderArgs) {
  return loadContent(context, 'content.article', params.slug);
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  const c = data.content;
  const url = `${data.origin}/blog/${c.slug}`;
  return contentMeta(data, `/blog/${c.slug}`, 'article', (description, image) => [
    {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: c.title,
      url,
      datePublished: c.publishedAt,
      dateModified: c.modifiedAt,
      ...(description === '' ? {} : { description }),
      ...(image === null ? {} : { image: [image] }),
      author:
        c.authorName === null
          ? { '@type': 'Organization', name: data.name }
          : { '@type': 'Person', name: c.authorName },
      publisher: { '@type': 'Organization', name: data.name },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { name: 'Beranda', item: `${data.origin}/` },
        { name: 'Blog', item: `${data.origin}/blog` },
        { name: c.title, item: url },
      ].map((x, i) => ({ '@type': 'ListItem', position: i + 1, ...x })),
    },
  ]);
}

export default function Article({ loaderData }: Route.ComponentProps) {
  const { content: c, cdnBaseUrl } = loaderData;
  return (
    <article className="content">
      <Breadcrumb
        items={[{ name: 'Beranda', href: '/' }, { name: 'Blog', href: '/blog' }, { name: c.title }]}
      />
      <h1>{c.title}</h1>
      <p className="content-meta">
        {[c.authorName, formatDate(c.publishedAt), c.categoryLabel]
          .filter((x) => x !== null)
          .join(' · ')}
      </p>
      {c.cover !== null && (
        <ProductImage
          className="content-image"
          media={c.cover}
          cdnBaseUrl={cdnBaseUrl}
          box="article"
          fallbackSize={960}
          eager
          priority
        />
      )}
      <Markdown source={c.body} images={c.images} cdnBaseUrl={cdnBaseUrl} />
    </article>
  );
}
