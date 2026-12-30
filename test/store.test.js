// Run with: npm test
// A fake store answers here, so no test touches a live site. Expected totals are
// real ones from the live store for product code 1014000872. The internal fields
// hold made-up markers, never real values.
import test, { beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
fs.writeFileSync(path.join(dir, 'cheap.csv'), 'Country,Region,Zip,Weight,Price\n*,*,*,0,5\n*,*,*,50,42\n');
process.env.SHIPPING_CSV = path.join(dir, 'none.csv'); // use the built-in rates
process.env.ZAMMAD_API_TOKEN = ''; // set but empty, so .env.local can't fill it in
test.after(() => fs.rmSync(dir, { recursive: true }));

const { thicknessCm, __test: { cache } } = await import('../lib/store.js');
const { executeTool } = await import('../lib/tools.js');
const { buildSystemPrompt } = await import('../lib/system-prompt.js');
const { BRANDS, costSettings, publicBrandConfig } = await import('../brands.js');
const { default: leaveMessage } = await import('../api/leave-message.js');

const SECRET = 'INTERNAL-MARKER';
const CODE = '1014000872';

// ---------- the fake store ----------

// covers/per are what the product page says one price buys.
const product = (name, mpn, price, attrs = {}, { tiers = [], covers, per = 'Sqft', stock = 'IN_STOCK' } = {}) =>
  ({ name, mpn, price, attrs, tiers, covers, per, stock, key: name.toLowerCase().replace(/\W+/g, '-') });

const box = (sqft, pcs, lb, more) => ({ area_per_box: sqft, pieces_per_box: pcs, weight_per_box: lb, ...more });
const stores = Object.values(BRANDS).map((b) => ({ code: b.storeCode, domain: b.domain }));
let catalog, calls, reply, pagesDown;
beforeEach(() => {
  catalog = [
    product('Premium Black 18X18 Polished', '101400087', 78.6, box('9', '4', '68', { thickness: '0.5"' }), { tiers: [[9, 73.05], [18, 65.25]], covers: '9.0000' }),
    product('China White Mosaic', '101000001', 14, box('10', '10', '50 ', { price_unit: 'Per Sqft', thickness: '5 mm or 0.2"', dimension: '12x12', material: 'Marble', surface_finish: 'Honed' }), { tiers: [[50, 13.12]], covers: '1.0000' }),
    product('Carrara Chair Rail', '101000002', 8.66, box('N/A', '10', '20', { price_unit: 'Per Piece' }), { tiers: [[80, 8.12]], covers: '1.0000', per: 'pc' }),
    product('Antique Crown Molding', '101000003', 76, box('N/A', '20', 'N/A', { price_unit: 'Per Piece' }), { covers: '20.0000', per: 'pc' }),
    product('Architecta Bullnose', '101000004', 114, box('20 LFT', '10', '38.9'), { covers: '20.0000' }),
    product('Paradise Mosaic', '101000005', 554.8, box('15.9', '10', '65.35'), { covers: '15.1000' }),
    product('Bluestone Paver', '101000008', 49.75, box('N/A', 'N/A', 'N/A', { dimension: '18x30' }), { covers: '3.7500' }),
    product('Scripter Bullnose', '101000009', 11.85, box('N/A', '10', '9', { dimension: '3x24' }), { covers: '1.0000' }),
    product('Beige Coping', '101000010', 39.11, box('2.666', '1', '40'), { covers: '2.6600' }),
    product('Heavy Slab', '101000006', 300, box('10', '1', '90', { must_ship_freight: '1' }), { covers: '10.0000' }),
    product('Two Hundred Tile', '101000007', 200, box('10', '5', '20', { thickness: 'Random' }), { covers: '10.0000', stock: 'OUT_OF_STOCK' }),
  ];
  calls = [];
  reply = null; // set to replace every answer from the store
  pagesDown = false; // set to make only the product pages fail
  cache.clear();
  for (const b of Object.values(BRANDS)) for (const k of ['smallOrderFee', 'smallOrderCutoff', 'ratesFile']) delete b[k];
  mock.method(globalThis, 'fetch', fakeStore);
});
afterEach(() => mock.restoreAll());

async function fakeStore(url, options = {}) {
  calls.push({ url, options });
  if (reply) return reply(url, options);
  if (!url.endsWith('/graphql')) {
    if (pagesDown) return new Response('', { status: 404 });
    const p = catalog.find((c) => url.endsWith(`/${c.key}.html`));
    // Findstone's page writes the same number HTML-encoded.
    const coverage = url.includes('findstone') ? `&quot;coverage&quot;&#x3A;${parseFloat(p.covers)},` : `"coverage":"${p.covers}",`;
    return new Response(`<html>${coverage}<b>MSRP Price:</b> <s>$9.44</s> /${p.per}</html>`);
  }
  // Like Magento: without a known Store header, every domain is Tilesbay.
  const store = stores.find((s) => s.code === options.headers.Store) || stores[0];
  const { search, size } = JSON.parse(options.body).variables;
  const words = search.toLowerCase().split(/\s+/);
  const items = catalog.filter((p) => p.mpn === search || words.some((w) => p.name.toLowerCase().split(' ').includes(w)));
  return Response.json({ data: {
    storeConfig: { store_code: store.code, base_url: `${store.domain}/` },
    products: { items: items.slice(0, size).map(toMagento) },
  } });
}

function toMagento(p) {
  const attrs = { mpn: p.mpn, must_ship_freight: '0', ...p.attrs };
  const internal = Object.fromEntries(['cost', 'cost_2', 'cost_3', 'notes', 'tier_price', 'some_new_field'].map((k) => [k, `${SECRET}-${k}`]));
  return {
    name: p.name, sku: `SKU-${p.mpn}`, url_key: p.key, url_suffix: '.html', stock_status: p.stock,
    price_range: { minimum_price: { final_price: { value: p.price } } },
    price_tiers: p.tiers.map(([quantity, value]) => ({ quantity, final_price: { value } })),
    custom_attributesV2: { items: [
      ...Object.entries({ ...internal, ...attrs }).map(([code, value]) => ({ code, value })),
      { code: 'color', selected_options: [{ label: 'Black' }, { label: 'Other' }] },
      { code: 'cost_4', selected_options: [{ label: `${SECRET}-option` }] },
    ] },
  };
}

const search = (query, more, brand = 'tilesbay') => executeTool('search_products', { query, ...more }, { brand });
const estimate = (product, amount, brand = 'tilesbay') => executeTool('estimate_order_cost', { product, ...amount }, { brand });
const sqft = (square_feet) => ({ square_feet });

// ---------- privacy ----------

const LISTED = ['area_per_box', 'weight_per_box', 'pieces_per_box', 'thickness', 'dimension', 'material',
  'color', 'surface_finish', 'price_unit', 'must_ship_freight', 'mpn'];

test('internal fields are dropped on arrival, and never reach the model, the cache or the logs', async () => {
  // Everything JSON.parse hands to our code: the earliest point a field could be kept.
  const parsed = [];
  const parse = JSON.parse;
  mock.method(JSON, 'parse', (...a) => { const v = parse(...a); parsed.push(v); return v; });
  const logs = [];
  for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logs.push(util.inspect(a, { depth: 9 })));
  const seen = [];
  for (const slug of Object.keys(BRANDS)) {
    seen.push(await search('mosaic', { min_thickness_cm: 0.1 }, slug), await search(CODE.slice(0, 9), {}, slug), await estimate('China White Mosaic', sqft(5), slug));
  }
  assert.equal(seen[0].products[0].color, 'Black, Other'); // listed fields do arrive
  assert.ok(cache.size > 0);
  const kept = new Set(parsed.flatMap((v) => v.data?.products.items || []).flatMap((i) => Object.keys(i.custom_attributesV2)));
  assert.deepEqual([...kept].sort(), [...LISTED].sort());

  // Broken replies: JSON.parse normally quotes the text it choked on.
  const raw = JSON.stringify({ data: { products: { items: [toMagento(catalog[0])] } } });
  assert.ok(raw.includes(SECRET));
  for (const [status, text] of [[200, raw.slice(0, -5)], [200, `${SECRET}`], [500, raw], [200, raw]]) {
    cache.clear();
    reply = () => new Response(text, { status });
    seen.push(await search('mosaic'), await estimate(CODE, sqft(9)));
  }
  assert.ok(logs.length >= 8);
  const everything = util.inspect([parsed, seen, logs, [...cache]], { depth: 20, maxStringLength: null, maxArrayLength: null });
  assert.ok(!everything.includes(SECRET), everything.match(new RegExp(`.{80}${SECRET}.{20}`))?.[0]);
});

// ---------- the right store ----------

test('each brand asks its own store, and links to its own site', async () => {
  for (const b of Object.values(BRANDS)) {
    calls = [];
    const { products } = await search('premium black', {}, b.slug);
    assert.equal(calls[0].url, `${b.domain}/graphql`);
    assert.equal(calls[0].options.headers.Store, b.storeCode);
    assert.equal(products[0].url, `${b.domain}/premium-black-18x18-polished.html`);
    assert.equal(publicBrandConfig(b.slug).storeCode, undefined);
  }
  assert.equal(new Set(Object.values(BRANDS).map((b) => b.storeCode)).size, 9);
});

test('an answer from the wrong store is refused', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  t.after(() => { BRANDS.findstone.storeCode = 'findstone_english'; });
  BRANDS.findstone.storeCode = 'typo'; // the store then answers as Tilesbay
  assert.equal((await search('premium black', {}, 'findstone')).unavailable, true);
  assert.match(log.mock.calls[0].arguments[0], /findstone: wrong store answered \(tilesbay_english\)/);
});

// ---------- the store is down ----------

test('no answer: no price, offer a person, and try again next time', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const blocked = '<title>Sucuri WebSite Firewall - Access Denied</title>';
  for (const [name, answer, logged] of [
    ['timeout', () => { throw new DOMException('x', 'TimeoutError'); }, /timed out/],
    ['refused', () => { throw new TypeError('fetch failed'); }, /could not connect/],
    ['error', () => new Response('oops', { status: 503 }), /HTTP 503/],
    ['firewall', () => new Response(blocked, { status: 403 }), /BLOCKED by the Sucuri firewall/],
  ]) {
    reply = answer;
    log.mock.resetCalls();
    calls = [];
    const s = await search('premium black');
    assert.deepEqual([s.count, s.unavailable], [0, true], name);
    assert.equal(calls.length, 1, `${name}: must not retry`);
    const e = await estimate(CODE, sqft(9));
    assert.deepEqual([e.needsHuman, e.reason, e.productCost], [true, 'store_unavailable', undefined], name);
    for (const r of [s.note, e.message]) assert.match(r, /do NOT state any price.*person/);
    assert.match(log.mock.calls[0].arguments[0], logged);
  }
  reply = null;
  assert.equal((await search('premium black')).products[0].price_per_box, 78.6);
  assert.match(buildSystemPrompt(BRANDS.lvp), /can't check the price right now and offer to connect/);
});

test('a warning is logged when mpn or must_ship_freight is missing from a whole reply', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const hide = (code, some = () => true) => async (url, options) => {
    if (!url.endsWith('/graphql')) { const r = reply; reply = null; try { return await fakeStore(url, options); } finally { reply = r; } }
    const items = catalog.slice(0, 3).map(toMagento);
    items.filter((_, i) => some(i)).forEach((i) => { i.custom_attributesV2.items = i.custom_attributesV2.items.filter((a) => a.code !== code); });
    const { storeCode, domain } = BRANDS.findstone;
    return Response.json({ data: { storeConfig: { store_code: storeCode, base_url: `${domain}/` }, products: { items } } });
  };
  for (const code of ['mpn', 'must_ship_freight']) {
    cache.clear();
    reply = hide(code);
    await executeTool('search_products', { query: 'tile' }, { brand: 'findstone' });
    assert.equal(log.mock.callCount(), 1, code);
    const line = log.mock.calls[0].arguments.join(' ');
    assert.match(line, new RegExp(`findstone: WARNING "${code}" is missing from all 3 products`));
    assert.doesNotMatch(line, new RegExp(SECRET));
    log.mock.resetCalls();
  }
  // one product without it is normal, and so is a search that finds nothing
  cache.clear();
  reply = hide('mpn', (i) => i === 0);
  await executeTool('search_products', { query: 'tile' }, { brand: 'findstone' });
  reply = null;
  await executeTool('search_products', { query: 'nothing' }, { brand: 'findstone' });
  await executeTool('search_products', { query: 'mosaic' }, { brand: 'findstone' });
  assert.equal(log.mock.callCount(), 0);
});

test('answers are cached for 10 minutes, per store', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  await search('premium black');
  const first = calls.length;
  await search('Premium Black');
  assert.equal(calls.length, first);
  await search('premium black', {}, 'lvp');
  assert.equal(calls.length, first * 2);
  t.mock.timers.tick(10 * 60 * 1000 + 1);
  await search('premium black');
  assert.equal(calls.length, first * 3);
});

// ---------- totals ----------

test('9 sqft: 1 box $78.60 + $80 shipping + $25 fee = $183.60', async () => {
  const r = await estimate(CODE, sqft(9));
  assert.deepEqual([r.boxes, r.productCost, r.shipping, r.smallOrderFee, r.estimatedTotal], [1, 78.6, 80, 25, 183.6]);
});

test('85 sqft: 10 boxes at $73.05 = $730.50, no fee, 680 lb goes to a person', async () => {
  const r = await estimate(CODE, sqft(85));
  assert.deepEqual([r.boxes, r.amountCovered, r.pricePerBox, r.productCost, r.smallOrderFee, r.totalWeightLb],
    [10, 90, 73.05, 730.5, 0, 680]);
  assert.deepEqual([r.needsHuman, r.reason, r.shipping], [true, 'freight', undefined]);
});

test('the tier is chosen by box count: 162 sqft = 18 boxes = $1,174.50', async () => {
  const quotes = await Promise.all([72, 81, 153, 162].map((n) => estimate(CODE, sqft(n))));
  assert.deepEqual(quotes.map((q) => [q.boxes, q.pricePerBox]), [[8, 78.6], [9, 73.05], [17, 73.05], [18, 65.25]]);
  assert.equal(quotes[3].productCost, 1174.5);
});

test('orders under $200 of product pay the $25 fee, exactly $200 does not', async () => {
  assert.equal((await estimate('China White Mosaic', sqft(14))).smallOrderFee, 25); // $196
  assert.equal((await estimate('Two Hundred Tile', sqft(10))).smallOrderFee, 0);
  for (const slug of Object.keys(BRANDS)) {
    assert.deepEqual(costSettings(slug), { smallOrderFee: 25, smallOrderCutoff: 200, ratesFile: 'tablerates.csv' });
  }
  assert.match(buildSystemPrompt(BRANDS.tilesbay), /Sample orders never pay it/);
});

test('fee and shipping rates can be set per store; a missing rates file goes to a person', async () => {
  Object.assign(BRANDS.tilesbay, { smallOrderFee: 30, ratesFile: path.join(dir, 'cheap.csv') });
  const r = await estimate(CODE, sqft(9));
  assert.deepEqual([r.smallOrderFee, r.shipping], [30, 42]);
  assert.equal((await estimate(CODE.slice(0, 9), sqft(9), 'findstone')).smallOrderFee, 25);
  BRANDS.tilesbay.ratesFile = path.join(dir, 'missing.csv');
  assert.equal((await estimate(CODE, sqft(9))).reason, 'no_rate');
});

test('must_ship_freight sends shipping to a person, even for a light order', async () => {
  const r = await estimate('Heavy Slab', sqft(10));
  assert.deepEqual([r.totalWeightLb, r.productCost, r.needsHuman, r.reason, r.shipping], [90, 300, true, 'freight', undefined]);
  delete catalog.find((p) => p.name === 'Heavy Slab').attrs.must_ship_freight;
  cache.clear();
  assert.equal((await estimate('Heavy Slab', sqft(10))).needsHuman, false);
});

test('out of stock is passed on', async () => {
  assert.equal((await search('two hundred tile')).products[0].in_stock, false);
  assert.match((await estimate('Two Hundred Tile', sqft(10))).stockNote, /OUT OF STOCK/);
});

// ---------- units ----------

test('price is per box, per piece or per sqft, as the product page says', async () => {
  for (const brand of ['tilesbay', 'findstone']) { // the two page layouts
    const by = async (name) => (await search(name, {}, brand)).products.find((p) => p.name.toLowerCase() === name);
    const pick = (p) => [p.sold_by, p.price, p.price_unit, p.price_per_box];
    assert.deepEqual(pick(await by('premium black 18x18 polished')), ['box', 8.73, '/sqft', 78.6]);
    assert.deepEqual(pick(await by('china white mosaic')), ['sqft', 14, '/sqft', undefined]);
    assert.deepEqual(pick(await by('carrara chair rail')), ['piece', 8.66, '/piece', undefined]);
    assert.deepEqual(pick(await by('antique crown molding')), ['box', 3.8, '/piece', 76]);
  }
});

test('pieces are multiplied as pieces, boxes as boxes', async () => {
  const rail = await estimate('Carrara Chair Rail', { pieces: 12 });
  assert.deepEqual([rail.quantity, rail.boxes, rail.pricePerPiece, rail.productCost, rail.totalWeightLb], [12, undefined, 8.66, 103.92, 24]);
  const mosaic = await estimate('China White Mosaic', sqft(49.5));
  assert.deepEqual([mosaic.quantity, mosaic.pricePerSqft, mosaic.productCost, mosaic.totalWeightLb], [50, 13.12, 656, 250]);
  const crown = await estimate('Antique Crown Molding', { pieces: 21 });
  assert.deepEqual([crown.boxes, crown.productCost, crown.reason], [2, 152, 'weight_unknown']);
  const paver = await estimate('Bluestone Paver', sqft(10)); // one 18x30 inch paver is 3.75 sqft
  assert.deepEqual([paver.soldBy, paver.quantity, paver.productCost, paver.reason], ['piece', 3, 149.25, 'weight_unknown']);
  const coping = await estimate('Beige Coping', sqft(5.3)); // the page rounds 2.666 to 2.66
  assert.deepEqual([coping.boxes, coping.productCost], [2, 78.22]);
  const wrongUnit = await estimate('Carrara Chair Rail', sqft(12));
  assert.deepEqual([wrongUnit.needClarify, wrongUnit.productCost], [true, undefined]);
});

test('unit not confirmed: no price at all, and a person quotes it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const check = async (name) => {
    const [p] = (await search(name)).products.filter((x) => x.name === name);
    assert.deepEqual([p.price, p.price_per_box, p.quantity_prices, p.sold_by], [null, undefined, undefined, undefined], name);
    const e = await estimate(name, { square_feet: 30, pieces: 30 });
    assert.deepEqual([e.needsHuman, e.reason, e.productCost], [true, 'unit_unknown', undefined], name);
  };
  await check('Architecta Bullnose'); // box size is in linear feet
  await check('Paradise Mosaic');     // page and API disagree on the box size
  await check('Scripter Bullnose');   // a 0.5 sqft trim piece the page prices per sqft
  cache.clear();
  pagesDown = true;
  await check('Premium Black 18X18 Polished'); // product page didn't load
});

// ---------- finding products ----------

test('the page code and the mpn both find the product, on every store', async () => {
  for (const b of Object.values(BRANDS)) {
    for (const code of ['101400087', `101400087${b.websiteId}`, `code 101400087${b.websiteId}`]) {
      const r = await search(code, {}, b.slug);
      assert.deepEqual(r.products.map((p) => p.name), ['Premium Black 18X18 Polished'], `${b.slug} ${code}`);
    }
  }
  assert.equal((await search('999999999')).count, 0);
});

test('an estimate never prices a different product from the one named', async () => {
  const r = await estimate('Premium White 18X18 Polished', sqft(9)); // the store suggests Premium Black
  assert.deepEqual([r.found, r.reason], [false, 'product_not_found']);
});

test('thickness is read from the store\'s wording, using the low end of a range', () => {
  const cm = (s) => { const v = thicknessCm(s); return v == null ? null : Math.round(v * 100) / 100; };
  assert.deepEqual(['0.32"', '5 mm or 0.2"', '3/4" or 2 cm', '1-1/4" or 3 cm', '1-1/4"', '3/4"', '2 to 3cm', '0.75" to 1.5"', 'Random', 'NA', undefined].map(cm),
    [0.81, 0.5, 2, 3, 3.18, 1.91, 2, 1.91, null, null, null]);
});

test('minimum thickness: confirmed matches only, or unconfirmed ones marked as such', async () => {
  const some = await search('premium china two', { min_thickness_cm: 1 });
  assert.deepEqual(some.products.map((p) => [p.name, p.thickness]), [['Premium Black 18X18 Polished', '0.5"']]);
  const none = await search('china two', { min_thickness_cm: 1 });
  assert.deepEqual(none.products.map((p) => [p.name, p.thickness]), [['Two Hundred Tile', 'unconfirmed']]);
  assert.match(none.thickness_note, /NOT confirmed.*person/);
  assert.match(buildSystemPrompt(BRANDS.findstone), /marked thickness "unconfirmed"/);
});

test('rounding up to full boxes is never called waste', async () => {
  const note = async (square_feet) => (await executeTool('estimate_order_cost', { product: CODE, square_feet }, { brand: 'tilesbay' })).roundingNote;
  assert.match(await note(85), /85 was rounded up to 10 full boxes.*No allowance for waste/);
  assert.equal(await note(90), undefined); // exactly 10 boxes, nothing was rounded
  assert.match(buildSystemPrompt(BRANDS.lvp), /only ONE reason a customer gets more than they asked for: we sell full boxes/);
});

test('coverage: boxes only when the box size is known', async () => {
  const room = { room_length_ft: 10, room_width_ft: 10 };
  const cover = (more) => executeTool('calculate_tile_coverage', { ...room, ...more }, { brand: 'tilesbay' });
  const unknown = await cover({});
  assert.deepEqual([unknown.total_sqft_to_order, unknown.boxes_to_order], [110, undefined]);
  // 110 sqft / 10 is exactly 11 boxes; float noise used to make it 12.
  assert.equal((await cover({ sqft_per_box: 10 })).boxes_to_order, 11);
  assert.equal((await cover({ sqft_per_box: 9 })).boxes_to_order, 13);
});

test('a missing Zammad token is logged, and the customer gets the friendly line', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await leaveMessage({ method: 'POST', headers: {}, body: { brand: 'lvp', email: 'a@example.com', message: 'hi' } }, res);
  const { email, phone } = BRANDS.lvp.contact;
  assert.deepEqual([res.code, res.body], [500, { ok: false, error: `We couldn't send your message. Please try again in a moment, or reach us at ${email} or ${phone}.` }]);
  assert.match(String(log.mock.calls[0].arguments[1]), /ZAMMAD_API_TOKEN is not set/);
  assert.equal(calls.length, 0); // Zammad was never called
});
