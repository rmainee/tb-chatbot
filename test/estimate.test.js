// Run with: npm test
// Expected totals are real ones from the live store for product code 1014000872.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A throwaway feed, set up before lib/catalog.js reads FEED_DIR.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-feed-'));
const item = (id, name, unit, price, special, weight) => `<product><id><![CDATA[${id}]]></id>
  <name><![CDATA[${name}]]></name><price>${price}</price><special_price>${special}</special_price>
  <price_unit><![CDATA[${unit}]]></price_unit><box_weight>${weight}</box_weight></product>`;
fs.writeFileSync(path.join(dir, 'tilesbay-feed.xml'), `<products>
  ${item('1014000872', 'Premium Black 18X18 Polished', '9.00 sqft', '78.6', '65.25', '68.00')}
  ${item('2', 'Mystery Slab', '', '50', '', '20')}
  ${item('3', 'Quarry Bullnose', '22.00 ct', '114.13', '96.25', '30')}</products>`);
const thick = (id, inches) => item(id, `Granite Paver ${id}`, '9.00 sqft', '50', '', '20')
  .replace('</product>', `<thick><![CDATA[${inches}]]></thick></product>`);
fs.writeFileSync(path.join(dir, 'findstone-feed.xml'), `<products>${thick('10', '')}${thick('11', '')}</products>`);
fs.writeFileSync(path.join(dir, 'patiopavers-feed.xml'), `<products>${thick('20', '0.37"')}${thick('21', '0.79"')}${thick('22', '')}</products>`);
fs.writeFileSync(path.join(dir, 'cheap.csv'), 'Country,Region,Zip,Weight,Price\n*,*,*,0,5\n*,*,*,50,42\n');
process.env.FEED_DIR = dir;
process.env.SHIPPING_CSV = path.join(dir, 'none.csv'); // use the built-in rates
process.env.ZAMMAD_API_TOKEN = ''; // set but empty, so .env.local can't fill it in
test.after(() => fs.rmSync(dir, { recursive: true }));

const { findProduct } = await import('../lib/catalog.js');
const { estimateOrder, quoteProduct } = await import('../lib/estimate.js');
const { executeTool } = await import('../lib/tools.js');
const { buildSystemPrompt } = await import('../lib/system-prompt.js');
const { BRANDS, costSettings } = await import('../brands.js');
const { default: leaveMessage } = await import('../api/leave-message.js');

const CODE = '1014000872';
const ctx = { brand: 'tilesbay' };
// Quantity prices from the live product page, qty in boxes. Not in our feed.
const priceTiers = [{ qty: 9, price: 73.05 }, { qty: 18, price: 65.25 }];
const withTiers = async () => ({ ...(await findProduct('tilesbay', CODE)), priceTiers });

const store = BRANDS.tilesbay;
const quoteWithTiers = async (squareFeet) => quoteProduct(await withTiers(), { squareFeet }, costSettings('tilesbay'));

beforeEach(() => {
  for (const b of Object.values(BRANDS)) for (const k of ['smallOrderFee', 'smallOrderCutoff', 'ratesFile']) delete b[k];
});

test('9 sqft: 1 box $78.60 + $80 shipping + $25 fee = $183.60', async () => {
  const r = await estimateOrder('tilesbay', { productQuery: CODE, squareFeet: 9 });
  assert.deepEqual([r.boxes, r.productCost, r.shipping, r.smallOrderFee, r.estimatedTotal], [1, 78.6, 80, 25, 183.6]);
});

test('85 sqft: 10 boxes at $73.05 = $730.50, no fee, 680 lb goes to a person', async () => {
  const r = await quoteWithTiers(85);
  assert.deepEqual([r.boxes, r.amountInFullBoxes, r.boxPrice, r.productCost, r.smallOrderFee, r.totalWeightLb],
    [10, 90, 73.05, 730.5, 0, 680]);
  assert.equal(r.needsHuman, true);
  assert.equal(r.reason, 'freight');
  assert.equal(r.shipping, undefined);
});

test('box price follows the quantity tiers', async () => {
  const quotes = await Promise.all([9, 72, 81, 153, 162].map(quoteWithTiers));
  assert.deepEqual(quotes.map((q) => q.boxPrice), [78.6, 78.6, 73.05, 73.05, 65.25]);
  assert.deepEqual([quotes[4].boxes, quotes[4].productCost], [18, 1174.5]);
});

test('no tiers in the feed: single-box price plus a note, never the "as low as" price', async () => {
  const r = await estimateOrder('tilesbay', { productQuery: CODE, squareFeet: 85 });
  assert.equal(r.boxPrice, 78.6);
  assert.match(r.priceNote, /may charge less/);
});

test('orders under $200 of product pay the $25 fee, exactly $200 does not', async () => {
  const fee = async (squareFeet) => (await estimateOrder('patiopavers', { productQuery: 'granite paver', squareFeet })).smallOrderFee;
  assert.deepEqual([await fee(27), await fee(36)], [25, 0]); // $150, $200
  for (const slug of Object.keys(BRANDS)) {
    assert.deepEqual(costSettings(slug), { smallOrderFee: 25, smallOrderCutoff: 200, ratesFile: 'tablerates.csv' });
  }
});

test('fee and cutoff are per store, and an order at the cutoff pays no fee', async () => {
  const fee = async (slug, q) => (await estimateOrder(slug, { productQuery: q, squareFeet: 9 })).smallOrderFee;
  Object.assign(store, { smallOrderFee: 30, smallOrderCutoff: 78.61 });
  BRANDS.findstone.smallOrderFee = 0;
  assert.equal(await fee('tilesbay', CODE), 30);
  assert.equal(await fee('findstone', 'granite paver'), 0);
  assert.equal(await fee('patiopavers', 'granite paver'), 25); // untouched store keeps the default
  store.smallOrderCutoff = 78.6;
  assert.equal(await fee('tilesbay', CODE), 0);
});

test('shipping rates are per store, and a missing rates file goes to a person', async () => {
  const quote = () => estimateOrder('tilesbay', { productQuery: CODE, squareFeet: 9 });
  store.ratesFile = path.join(dir, 'cheap.csv');
  assert.equal((await quote()).shipping, 42);
  store.ratesFile = path.join(dir, 'missing.csv');
  const r = await quote();
  assert.deepEqual([r.needsHuman, r.reason, r.shipping], [true, 'no_rate', undefined]);
});

test('thickness: unconfirmed when the feed has none, a hard filter when it does', async () => {
  const find = (brand) => executeTool('search_products', { query: 'granite paver', min_thickness_cm: 1.5 }, { brand });
  const none = await find('findstone');
  assert.equal(none.count, 2);
  assert.ok(none.products.every((p) => p.thickness === 'unconfirmed' && p.thickness_in === undefined));
  assert.match(none.thickness_note, /NOT confirmed.*person/);
  const some = await find('patiopavers');
  assert.deepEqual(some.products.map((p) => [p.code, p.thickness_in, p.thickness]), [['21', 0.79, undefined]]);
  const unasked = await executeTool('search_products', { query: 'granite paver' }, { brand: 'findstone' });
  assert.equal(unasked.thickness_note, undefined);
  assert.match(buildSystemPrompt(BRANDS.findstone), /marked thickness "unconfirmed"/);
});

test('items sold by the piece also round up to full boxes', async () => {
  const r = await estimateOrder('tilesbay', { productQuery: 'Quarry Bullnose', pieces: 23 });
  assert.deepEqual([r.boxes, r.productCost, r.totalWeightLb], [2, 228.26, 60]);
});

test('search returns sqft and price per box, and leaves them out when unknown', async () => {
  const known = (await executeTool('search_products', { query: CODE }, ctx)).products[0];
  assert.deepEqual([known.sqft_per_box, known.price_per_box, known.price], [9, 78.6, 8.73]);
  const unknown = (await executeTool('search_products', { query: 'mystery slab' }, ctx)).products[0];
  assert.equal(unknown.sqft_per_box, undefined);
  assert.equal(unknown.price_per_box, undefined);
});

test('coverage: boxes only when the box size is known', async () => {
  const room = { room_length_ft: 10, room_width_ft: 10 };
  const unknown = await executeTool('calculate_tile_coverage', room, ctx);
  assert.equal(unknown.total_sqft_to_order, 110);
  assert.equal(unknown.boxes_to_order, undefined);
  // 110 sqft / 10 is exactly 11 boxes; float noise used to make it 12.
  assert.equal((await executeTool('calculate_tile_coverage', { ...room, sqft_per_box: 10 }, ctx)).boxes_to_order, 11);
  assert.equal((await executeTool('calculate_tile_coverage', { ...room, sqft_per_box: 9 }, ctx)).boxes_to_order, 13);
});

test('leave-message returns the shared error when the Zammad token is missing', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('must not call Zammad'));
  t.mock.method(console, 'error', () => {});
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await leaveMessage({ method: 'POST', body: { email: 'a@example.com', message: 'hi' } }, res);
  assert.equal(res.code, 500);
  assert.deepEqual(res.body, { ok: false, error: 'Server missing ZAMMAD_API_TOKEN' });
});
