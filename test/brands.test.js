// Runs the real widget.js for each of the 9 stores against a stand-in page. Its
// ticket calls go to the real handlers, and Zammad is a stub that records them.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

process.env.ZAMMAD_API_TOKEN = 'test-token'; // set first, so .env.local can't override
process.env.ZAMMAD_API_URL = 'http://zammad.test/api/v1';
process.env.ZAMMAD_GROUP = 'FALLBACK';

const { BRANDS, publicBrandConfig } = await import('../brands.js');
const { getKnowledge } = await import('../lib/knowledge.js');
const { default: chatTicket } = await import('../api/chat-ticket.js');
const { default: leaveMessage } = await import('../api/leave-message.js');
const widgetSource = fs.readFileSync(new URL('../public/widget.js', import.meta.url), 'utf8');

const SLUGS = ['tilesbay', 'findstone', 'flooringntile', 'backsplash', 'floortiles', 'patiopavers', 'porcelaintile', 'stackedstone', 'lvp'];

// ---- Zammad stub ----
let tickets, refuse;
beforeEach(() => { tickets = []; refuse = () => null; });
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url, opts = {}) => {
  assert.ok(String(url).startsWith('http://zammad.test/'), `unexpected request to ${url}`);
  if (!String(url).endsWith('/tickets')) return reply(200, []);
  const body = JSON.parse(opts.body);
  tickets.push(body);
  const status = refuse(body);
  return status ? reply(status, { error: 'refused' }) : reply(201, { id: tickets.length, number: '1' });
};
const call = async (handler, body) => {
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ method: 'POST', headers: {}, body }, res);
  return res;
};

// ---- just enough of a page to run the widget ----
class El {
  constructor() {
    Object.assign(this, { kids: {}, on: {}, className: '', textContent: '', value: '', style: { setProperty() {} } });
    this.classList = { add() {}, remove() {}, contains: () => false };
  }
  querySelector(sel) { return (this.kids[sel] ??= new El()); }
  querySelectorAll() { return []; }
  addEventListener(name, fn) { this.on[name] = fn; }
  appendChild(c) { return c; }
  attachShadow() { return new El(); }
  focus() {}
  remove() {}
}
const settle = () => new Promise((r) => setTimeout(r, 5));

async function loadWidget(slug, { attrs = {}, configDelay = 0 } = {}) {
  const made = [], sent = [], chats = [];
  const byClass = (c) => made.filter((e) => e.className === c);
  const attributes = { 'data-brand': slug, ...attrs };
  const storage = { getItem: () => null, setItem() {} };
  const window = {
    location: { href: 'https://store.test/' }, sessionStorage: storage, localStorage: storage,
    ZammadWS: class { constructor(o) { Object.assign(this, o); chats.push(this); } connect() {} startSession() {} sendMessage() {} close() {} },
  };
  const fetch = async (url, opts) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/brand-config') {
      await new Promise((r) => setTimeout(r, configDelay));
      return reply(200, publicBrandConfig(searchParams.get('brand')));
    }
    if (pathname === '/api/agent-alias') return reply(200, { alias: null });
    const body = JSON.parse(opts.body);
    sent.push({ pathname, ...body });
    if (pathname === '/api/chat') return reply(200, { reply: 'ok', contact: { name: 'Pat', email: 'pat@example.com', phone: '1' } });
    const res = await call(pathname === '/api/leave-message' ? leaveMessage : chatTicket, body);
    return reply(res.code, res.body);
  };
  vm.runInNewContext(widgetSource, {
    window, fetch, URL, console, navigator: { userAgent: '' }, setTimeout() {}, clearTimeout() {}, alert: assert.fail,
    document: {
      currentScript: { src: 'https://chat.test/widget.js', getAttribute: (n) => attributes[n] ?? null },
      createElement: () => { const e = new El(); made.push(e); return e; },
      body: new El(), head: new El(),
    },
  });
  const panel = byClass('tbc-panel')[0];
  const $ = (sel) => panel.querySelector(sel);
  return {
    $, sent, chats, last: (c) => byClass(c).at(-1),
    open: () => byClass('tbc-bubble')[0].on.click(),
    say: async (text) => { $('.tbc-input').value = text; $('.tbc-send').on.click(); await settle(); },
    askForAgent: async () => { $('.tbc-handoff-btn').on.click(); await settle(); },
    leaveMessage: async () => {
      const form = byClass('tbc-leave-form').at(-1);
      form.querySelector('.tbc-lm-email').value = 'pat@example.com';
      form.querySelector('.tbc-lm-msg').value = 'call me';
      await form.querySelector('.tbc-lm-send').on.click();
    },
  };
}

test('the 9 stores share no group, chat id, name, email or contact page', () => {
  assert.deepEqual(Object.keys(BRANDS), SLUGS);
  const all = Object.values(BRANDS);
  for (const pick of [(b) => b.zammadGroup, (b) => b.zammadChatId, (b) => b.name, (b) => b.contact.email, (b) => b.domain]) {
    assert.equal(new Set(all.map(pick)).size, 9);
  }
});

for (const slug of SLUGS) {
  test(`${slug}: own group, chat id, name, email and contact page`, async () => {
    const b = BRANDS[slug];
    const w = await loadWidget(slug);
    await settle();

    // name and avatar letter
    assert.equal(w.$('.tbc-title-text').textContent, b.header);
    assert.equal(w.$('.tbc-input').placeholder, `Chat with ${b.name}...`);
    w.open();
    assert.equal(w.last('tbc-row-avatar').textContent, b.name[0].toUpperCase());

    // chat ticket group
    await w.say('hello');
    assert.deepEqual(tickets.map((t) => t.group), [b.zammadGroup]);

    // live chat id, and the store's own name is back after the agent leaves
    await w.askForAgent();
    assert.equal(w.chats[0].chatId, b.zammadChatId);
    w.chats[0].onStart({ name: 'Sam' });
    assert.equal(w.$('.tbc-title-text').textContent, 'Sam');
    w.chats[0].onClosed();
    assert.equal(w.$('.tbc-title-text').textContent, b.header);

    // leave-message group, then the email shown when sending fails
    await w.askForAgent();
    w.chats[1].onStatus('offline');
    await w.leaveMessage();
    assert.equal(tickets.at(-1).group, b.zammadGroup);
    refuse = () => 500;
    await w.leaveMessage();
    assert.ok(w.last('tbc-msg system').textContent.includes(`Please email ${b.contact.email}.`));

    // every ticket call carried the brand
    const calls = w.sent.filter((c) => c.pathname !== '/api/chat').map((c) => [c.action || c.pathname, c.brand]);
    assert.deepEqual(calls.sort(), [['/api/leave-message', slug], ['/api/leave-message', slug], ['contact', slug], ['handoff', slug], ['message', slug]]);

    // contact page
    const links = getKnowledge(slug).match(/https?:\/\/\S*\/contact\S*/g);
    assert.deepEqual(links, [`${b.domain}/contact`]);
  });
}

test('data-chat-id still overrides the brand chat id', async () => {
  const w = await loadWidget('findstone', { attrs: { 'data-chat-id': '42' } });
  await w.askForAgent();
  assert.equal(w.chats[0].chatId, 42);
});

test('asking for an agent before the config arrives waits for the right chat', async () => {
  const w = await loadWidget('lvp', { configDelay: 30 });
  assert.notEqual(w.$('.tbc-title-text').textContent, BRANDS.tilesbay.header);
  await w.askForAgent();
  assert.equal(w.chats.length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.chats[0].chatId, BRANDS.lvp.zammadChatId);
});

test('a refused group falls back to the default group and is logged', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  refuse = (body) => (body.group === 'FS' ? 422 : null);
  const chat = await call(chatTicket, { action: 'message', client_id: 'c1', brand: 'findstone', customerMsg: 'hi' });
  const left = await call(leaveMessage, { brand: 'findstone', email: 'a@example.com', message: 'hi' });
  assert.deepEqual(tickets.map((x) => x.group), ['FS', 'FALLBACK', 'FS', 'FALLBACK']);
  assert.deepEqual([chat.code, chat.body.ok, left.code, left.body.ok], [200, true, 200, true]);
  assert.equal(log.mock.callCount(), 2);
  assert.match(log.mock.calls[0].arguments[0], /findstone.*"FS".*422.*"FALLBACK"/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /test-token/);
});

test('an old cached widget that sends no brand still gets a ticket, in the default group', async () => {
  await call(chatTicket, { action: 'message', client_id: 'c2', customerMsg: 'hi' });
  assert.deepEqual(tickets.map((x) => x.group), ['FALLBACK']);
});

test('widget.js names no store and no store email', () => {
  assert.doesNotMatch(widgetSource, /Tilesbay Assistant|Chat with Tilesbay|csr@/);
});
