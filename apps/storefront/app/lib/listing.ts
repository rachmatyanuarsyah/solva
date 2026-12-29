import { item, type Item } from './events';
import type { ProductCard } from './types';

/** Item `view_item_list`; produk tanpa SKU yang dapat dijual tidak punya `item_id`. */
export const cardItems = (products: readonly ProductCard[]): Item[] =>
  products.flatMap((p) => (p.skuCode === null ? [] : [item(p.skuCode, p.name, p.price)]));
