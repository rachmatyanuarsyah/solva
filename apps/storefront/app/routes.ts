import { type RouteConfig, index, route } from '@react-router/dev/routes';

// Rute S2a (kontrak R1a 08 §0, §6). /akun, /keranjang, /checkout, /blog, /halaman
// belum ada (S2b/S4/S2d) → 404 lewat rute "*".
export default [
  index('routes/home.tsx'),
  route('kategori/:slug', 'routes/category.tsx'),
  route('produk/:slug', 'routes/product.tsx'),
  route('cari', 'routes/search.tsx'),
  route('robots.txt', 'routes/robots.ts'),
  route('sitemap.xml', 'routes/sitemap.ts', { id: 'sitemap-index' }),
  route('sitemaps/:file', 'routes/sitemap.ts', { id: 'sitemap-page' }),
  route('*', 'routes/not-found.tsx'),
] satisfies RouteConfig;
