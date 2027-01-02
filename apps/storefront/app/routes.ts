import { type RouteConfig, index, route } from '@react-router/dev/routes';

// Rute S2a (kontrak R1a 08 §0, §6) + S4b (09 §5.2: /keranjang, /checkout, /pesanan, tanpa
// cache HTML). /blog dan /halaman: kontrak R1a 20 §4.
export default [
  index('routes/home.tsx'),
  route('kategori/:slug', 'routes/category.tsx'),
  route('produk/:slug', 'routes/product.tsx'),
  route('cari', 'routes/search.tsx'),
  route('blog', 'routes/blog.tsx'),
  route('blog/:slug', 'routes/article.tsx'),
  route('halaman/:slug', 'routes/static-page.tsx'),
  route('keranjang', 'routes/cart.tsx'),
  route('checkout', 'routes/checkout.tsx'),
  route('pesanan', 'routes/order.tsx'),
  // Kontrak R1a 10 §7.2: tautan email → cookie + 303 ke /pesanan.
  route('pesanan/akses/:token', 'routes/order-access.tsx'),
  // Kontrak R1a 18 §8 (SCR-009).
  route('akun', 'routes/account/home.tsx'),
  route('akun/masuk', 'routes/account/login.tsx'),
  route('akun/daftar', 'routes/account/request.tsx', { id: 'account-register' }),
  route('akun/lupa-password', 'routes/account/request.tsx', { id: 'account-forgot' }),
  route('akun/akses/:token', 'routes/account/access.tsx'),
  route('akun/password', 'routes/account/password.tsx'),
  route('akun/profil', 'routes/account/profile.tsx'),
  route('akun/alamat', 'routes/account/addresses.tsx'),
  route('akun/pesanan', 'routes/account/orders.tsx'),
  route('akun/pesanan/:number', 'routes/account/order.tsx'),
  route('robots.txt', 'routes/robots.ts'),
  route('sitemap.xml', 'routes/sitemap.ts', { id: 'sitemap-index' }),
  route('sitemaps/:file', 'routes/sitemap.ts', { id: 'sitemap-page' }),
  route('*', 'routes/not-found.tsx'),
] satisfies RouteConfig;
