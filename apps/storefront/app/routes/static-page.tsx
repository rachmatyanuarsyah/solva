import { contentMeta, loadContent } from '../lib/content';
import { Markdown } from '../markdown';
import { ProductImage } from '../picture';
import type { Route } from './+types/static-page';

export function loader({ context, params }: Route.LoaderArgs) {
  return loadContent(context, 'content.page', params.slug);
}

export function meta({ data }: Route.MetaArgs) {
  return data === undefined ? [] : contentMeta(data, `/halaman/${data.content.slug}`, 'website');
}

export default function StaticPage({ loaderData }: Route.ComponentProps) {
  const { content: c, cdnBaseUrl } = loaderData;
  return (
    <article className="content">
      <h1>{c.title}</h1>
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
