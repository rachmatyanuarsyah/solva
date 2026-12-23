import { type RouteConfig, index, route } from '@react-router/dev/routes';

// Rute S2a (kontrak R1a 08 §0, §6) + S4b (09 §5.2: /keranjang, /checkout, /pesanan, tanpa
// cache HTML). /akun, /blog, /halaman belum ada (S2b/S2d) → 404 lewat rute "*".
export default [
  index('routes/home.tsx'),
  route('kategori/:slug', 'routes/category.tsx'),
  route('produk/:slug', 'routes/product.tsx'),
  route('cari', 'routes/search.tsx'),
  route('keranjang', 'routes/cart.tsx'),
  route('checkout', 'routes/checkout.tsx'),
  route('pesanan', 'routes/order.tsx'),
  // Kontrak R1a 10 §7.2: tautan email → cookie + 303 ke /pesanan.
  route('pesanan/akses/:token', 'routes/order-access.tsx'),
  route('robots.txt', 'routes/robots.ts'),
  route('sitemap.xml', 'routes/sitemap.ts', { id: 'sitemap-index' }),
  route('sitemaps/:file', 'routes/sitemap.ts', { id: 'sitemap-page' }),
  route('*', 'routes/not-found.tsx'),
] satisfies RouteConfig;
