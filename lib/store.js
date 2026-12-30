// lib/store.js — live product data from each store's public /graphql.
//
// PRIVACY: custom_attributesV2 also returns internal fields (cost, cost_2,
// cost_3, notes, tier_price...). dropInternal() runs while the reply is being
// parsed, so only the ATTRIBUTES below ever exist outside JSON.parse. Never log
// or cache a raw reply, and never put reply text in an error message.
//
// STORE: every domain answers as Tilesbay unless the Store header is sent. Each
// reply says which store answered, and we refuse it if it isn't the right one.
//
// UNIT: price is for one thing you can add to the cart: a box, a single piece, or
// one sqft (a mosaic sheet). The API fields don't say which, and price_unit is
// often wrong. The product page does ("coverage", used by its own calculator), so
// saleUnit() reads it there. If page and API disagree, the unit is unknown and
// nothing is priced.

import { getBrand } from '../brands.js';

const ATTRIBUTES = new Set([
  'area_per_box', 'weight_per_box', 'pieces_per_box', 'thickness', 'dimension', 'material',
  'color', 'surface_finish', 'price_unit', 'must_ship_freight', 'mpn',
]);

// What breaks if Magento stops returning a field we depend on.
const MISSING = {
  mpn: 'Product codes will not match until it is back.',
  must_ship_freight: 'Every shipping quote goes to a person until it is back.',
};

const TIMEOUT_MS = 5000;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 1000;

const PRODUCTS = `query ($search: String!, $size: Int!) {
  storeConfig { store_code base_url }
  products(search: $search, pageSize: $size) {
    items {
      name sku url_key url_suffix stock_status
      price_range { minimum_price { final_price { value } } }
      price_tiers { quantity final_price { value } }
      custom_attributesV2 { items {
        code
        ... on AttributeValue { value }
        ... on AttributeSelectedOptions { selected_options { label } }
      } }
    }
  }
}`;

/** The store didn't give a usable answer. Callers must not quote anything. */
export class StoreUnavailable extends Error {}

// ---------- cache (cleaned data only) ----------

const cache = new Map(); // key -> { at, value }

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await load(); // failures throw, so they are never cached
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); // oldest entry
  cache.set(key, { at: Date.now(), value });
  return value;
}

// ---------- requests ----------

async function get(brand, url, options) {
  let status, text;
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    status = res.status;
    text = await res.text();
  } catch (e) {
    throw fail(brand, e.name === 'TimeoutError' ? 'timed out' : 'could not connect');
  }
  // Sucuri's block page. Don't retry or work around it: the server needs allowing.
  if (/Access Denied/i.test(text) && /sucuri/i.test(text)) {
    throw fail(brand, `BLOCKED by the Sucuri firewall (HTTP ${status}); this server needs to be allowed`);
  }
  if (status !== 200) throw fail(brand, `HTTP ${status}`);
  return text;
}

function fail(brand, why) {
  console.error(`[store] ${brand.slug}: ${why}`);
  return new StoreUnavailable(`${brand.slug}: ${why}`);
}

// JSON.parse reviver: keeps only ATTRIBUTES, as { code: text }.
function dropInternal(key, value) {
  if (key !== 'custom_attributesV2') return value;
  const kept = {};
  for (const a of value?.items || []) {
    if (ATTRIBUTES.has(a?.code)) kept[a.code] = a.value ?? (a.selected_options || []).map((o) => o.label).join(', ');
  }
  return kept;
}

async function search(brand, text, size) {
  return cached(`${brand.slug}|${size}|${text.toLowerCase()}`, async () => {
    const reply = await get(brand, `${brand.domain}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Store: brand.storeCode },
      body: JSON.stringify({ query: PRODUCTS, variables: { search: text, size } }),
    });
    let data;
    try { ({ data } = JSON.parse(reply, dropInternal)); }
    catch { throw fail(brand, 'reply was not JSON'); } // e.message would quote the reply
    if (!data?.products?.items) throw fail(brand, 'reply had no products');
    const { store_code: code, base_url: base } = data.storeConfig || {};
    if (code !== brand.storeCode || hostOf(base) !== hostOf(brand.domain)) {
      throw fail(brand, `wrong store answered (${code})`);
    }
    const { items } = data.products;
    for (const code of ['mpn', 'must_ship_freight']) {
      if (items.length && items.every((i) => i.custom_attributesV2?.[code] == null)) {
        console.warn(`[store] ${brand.slug}: WARNING "${code}" is missing from all ${items.length} products in this reply. Was it hidden in Magento? ${MISSING[code]}`);
      }
    }
    return items.map((item) => toProduct(brand, item));
  });
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return null; }
}

// ---------- values ----------

// Plain numbers only. "N/A", "Loose" and "20 LFT" (linear feet) are not a size.
function plainNumber(v) {
  const s = String(v ?? '').replace(/,/g, '').trim();
  return /^\d*\.?\d+$/.test(s) && Number(s) > 0 ? Number(s) : null;
}

// '0.32"', '5 mm or 0.2"', '1-1/4" or 3 cm' -> cm. A range ('2 to 3cm') gives its
// low end. "Random" and "NA" give null.
export function thicknessCm(text) {
  const s = String(text || '');
  const metric = s.match(/([\d.]+)\s*(?:to\s*[\d.]+\s*)?(mm|cm)/i);
  if (metric) return Number(metric[1]) / (metric[2].toLowerCase() === 'mm' ? 10 : 1);
  const inches = s.match(/(?:(\d+)-)?(\d+)\/(\d+)\s*"/) || s.match(/([\d.]+)\s*"/);
  if (!inches) return null;
  return 2.54 * (inches.length === 4 ? Number(inches[1] || 0) + inches[2] / inches[3] : Number(inches[1]));
}

function toProduct(brand, item) {
  const a = item.custom_attributesV2 || {};
  return {
    code: a.mpn,
    sku: item.sku,
    name: item.name,
    url: `${brand.domain}/${item.url_key}${item.url_suffix || ''}`,
    inStock: item.stock_status === 'IN_STOCK',
    price: item.price_range?.minimum_price?.final_price?.value ?? null, // for one sale unit
    priceTiers: (item.price_tiers || []).map((t) => ({ qty: t.quantity, price: t.final_price.value })),
    sqftPerBox: plainNumber(a.area_per_box),
    piecesPerBox: plainNumber(a.pieces_per_box),
    boxWeight: plainNumber(a.weight_per_box),
    mustShipFreight: a.must_ship_freight !== '0', // missing counts as yes: a person checks
    thickness: a.thickness,
    thicknessCm: thicknessCm(a.thickness),
    size: a.dimension,
    material: a.material,
    color: a.color,
    finish: a.surface_finish,
  };
}

// ---------- lookups ----------

// The page shows mpn + the store's website id (101400087 + 2 on Tilesbay, + 10 on
// Stacked Stone). The store's own search only knows the mpn, so accept both.
async function byCode(brand, digits) {
  const wanted = [digits];
  if (digits.endsWith(brand.websiteId)) wanted.push(digits.slice(0, -brand.websiteId.length));
  for (const code of wanted) {
    const found = (await search(brand, code, 5)).filter((p) => p.code === code || p.sku === code);
    if (found.length) return found;
  }
  return [];
}

const codeIn = (query) => query.match(/\b\d{9,13}\b/)?.[0];

export async function findProducts(slug, query, limit) {
  const text = String(query || '').trim();
  if (!text) return [];
  const digits = codeIn(text);
  const brand = getBrand(slug);
  return digits ? byCode(brand, digits) : search(brand, text, limit);
}

/** One product to quote: by code, exact name or SKU, or a name containing every word. */
export async function findProduct(slug, query) {
  const found = await findProducts(slug, query, 10);
  const q = String(query || '').trim().toLowerCase();
  const words = q.split(/\s+/);
  return (codeIn(q) && found[0])
    || found.find((p) => p.name.toLowerCase() === q || p.sku.toLowerCase() === q)
    || found.find((p) => words.every((w) => p.name.toLowerCase().includes(w)))
    || null;
}

/**
 * What one price buys: { soldBy: 'box'|'piece'|'sqft', per: 'sqft'|'piece', covers, weight }
 * covers = sqft or pieces in one sale unit; weight = lb per sale unit, null if unknown.
 * Returns null when it can't be confirmed.
 */
export async function saleUnit(slug, p) {
  let page;
  try {
    page = await cached(`page|${p.url}`, async () => {
      const html = await get(getBrand(slug), p.url);
      const covers = html.match(/(?:"|&quot;)coverage(?:"|&quot;)\s*(?::|&#x3A;)\s*(?:"|&quot;)?([\d.]+)/)?.[1];
      const label = html.replace(/<[^>]*>/g, ' ').match(/MSRP Price:\s*\$[\d.,]+\s*\/\s*(sqft|pc)\b/i)?.[1];
      return { covers: Number(covers) || null, per: label && (label.toLowerCase() === 'pc' ? 'piece' : 'sqft') };
    });
  } catch (e) {
    if (e instanceof StoreUnavailable) return null; // already logged
    throw e;
  }
  const { covers, per } = page;
  if (!covers || !per) return null;
  const same = (n) => Math.abs(covers - n) <= n * 0.01; // the page rounds 2.666 to 2.66
  const perBox = per === 'sqft' ? p.sqftPerBox : p.piecesPerBox;
  if (perBox) {
    if (covers === 1) return { soldBy: per, per, covers, weight: p.boxWeight && p.boxWeight / perBox };
    return same(perBox) ? { soldBy: 'box', per, covers, weight: p.boxWeight } : null;
  }
  // No box size listed, but one price covers exactly one piece (an 18x30 inch paver is 3.75 sqft).
  const [, w, h] = String(p.size).match(/^([\d.]+)\s*x\s*([\d.]+)$/i) || [];
  return per === 'sqft' && same((w * h) / 144) ? { soldBy: 'piece', per, covers, weight: null } : null;
}

export const __test = { cache };
