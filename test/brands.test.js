// Runs the real widget.js for each of the 9 stores against a stand-in page. Its
// ticket calls go to the real handlers, and Zammad is a stub that records them.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

process.env.ZAMMAD_API_TOKEN = 'test-token'; // set first, so .env.local can't override
process.env.ZAMMAD_API_URL = 'http://zammad.test/api/v1';
process.env.ZAMMAD_GROUP = 'FALLBACK';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-brands-'));
process.env.CHAT_TICKETS_FILE = path.join(dir, 'chat-tickets.json');
test.after(() => fs.rmSync(dir, { recursive: true }));

const { BRANDS, publicBrandConfig } = await import('../brands.js');
const { getKnowledge } = await import('../lib/knowledge.js');
const { buildSystemPrompt } = await import('../lib/system-prompt.js');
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

async function loadWidget(slug, { attrs = {}, configDelay = 0, answer = () => ({ reply: 'ok', contact: { name: 'Pat', email: 'pat@example.com', phone: '1' } }), crypto = globalThis.crypto } = {}) {
  const made = [], sent = [], chats = [], timers = [];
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
    if (pathname === '/api/chat') return reply(200, answer(body));
    const res = await call(pathname === '/api/leave-message' ? leaveMessage : chatTicket, body);
    return reply(res.code, res.body);
  };
  vm.runInNewContext(widgetSource, {
    window, fetch, URL, crypto, console: { log() {}, error() {} }, navigator: { userAgent: '' }, setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {}, alert: assert.fail,
    document: {
      currentScript: { src: 'https://chat.test/widget.js', getAttribute: (n) => attributes[n] ?? null },
      createElement: () => { const e = new El(); made.push(e); return e; },
      body: new El(), head: new El(),
    },
  });
  const panel = byClass('tbc-panel')[0];
  const $ = (sel) => panel.querySelector(sel);
  return {
    $, sent, chats, timers, last: (c) => byClass(c).at(-1), count: (c) => byClass(c).length,
    shown: () => made.filter((e) => /^tbc-(msg|chip)/.test(e.className)).map((e) => e.innerHTML || e.textContent),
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

    // leave-message group, then the contact shown when sending fails
    await w.askForAgent();
    w.chats[1].onStatus('offline');
    await w.leaveMessage();
    assert.equal(tickets.at(-1).group, b.zammadGroup);
    refuse = () => 500;
    await w.leaveMessage();
    assert.ok(w.last('tbc-msg system').textContent.endsWith(`or reach us at ${b.contact.email} or ${b.contact.phone}.`));

    // every ticket call carried the brand
    const calls = w.sent.filter((c) => c.pathname !== '/api/chat').map((c) => [c.action || c.pathname, c.brand]);
    assert.deepEqual(calls.sort(), [['/api/leave-message', slug], ['/api/leave-message', slug], ['contact', slug], ['handoff', slug], ['message', slug]]);

    // contact page
    const links = getKnowledge(slug).match(/https?:\/\/\S*\/contact\S*/g);
    assert.deepEqual(links, [`${b.domain}/contact`]);
  });
}

// ---------- handoff ----------

test('[[HANDOFF]] opens live chat and is never shown, stored or sent on', async () => {
  for (const tag of ['[[HANDOFF]]', '[[handoff]]', '[[ HANDOFF ]]', '[HANDOFF]']) {
    const w = await loadWidget('findstone', { answer: () => ({ reply: `Connecting you now.\n\n${tag}` }) });
    await settle();
    await w.say('can I talk to someone?');
    assert.equal(w.chats.length, 1, tag);
    assert.equal(w.chats[0].chatId, BRANDS.findstone.zammadChatId);
    assert.ok(w.shown().includes('Connecting you now.'), tag);
    assert.doesNotMatch(JSON.stringify([w.shown(), w.sent, tickets]), /HANDOFF/i, tag);
    // nobody online: the message form, once, even if the socket then fails too
    w.chats[0].onStatus('offline');
    w.chats[0].onConnectionError();
    assert.equal(w.count('tbc-leave-form'), 1);
  }
});

test('an offer alone does not connect anyone', async () => {
  const w = await loadWidget('findstone', { answer: () => ({ reply: 'Want me to connect you?\n\n[[BUTTONS: Yes, connect me | No thanks]]' }) });
  await w.say('do you price match?');
  assert.equal(w.chats.length, 0);
  assert.ok(w.shown().includes('Yes, connect me'));
});

test('live chat that never answers also ends in the message form', async () => {
  const w = await loadWidget('findstone');
  await w.askForAgent();
  w.timers.find((t) => t.ms === 10000).fn();
  assert.equal(w.count('tbc-leave-form'), 1);
});

test('the bot is told when to add [[HANDOFF]]', () => {
  for (const b of Object.values(BRANDS)) assert.match(buildSystemPrompt(b), /\[\[HANDOFF\]\][\s\S]*ONLY when the customer asks for a person/);
});

// ---------- the visitor's side of the limits and errors ----------

test('the chat id is a random UUID, new for every chat, also where randomUUID is missing', async () => {
  const id = async (options) => {
    const w = await loadWidget('lvp', options);
    await w.say('hi');
    return w.sent.find((s) => s.client_id).client_id;
  };
  const [a, b] = [await id(), await id()];
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  const old = await id({ crypto: { getRandomValues: (x) => globalThis.crypto.getRandomValues(x) } });
  assert.match(old, /^\d+(-\d+){3}$/);
  assert.ok(old.length <= 64);
});

test('a failed message shows the friendly line only, and is not sent again', async () => {
  let fail = true;
  const line = 'That message is too long for me to read. Please send a shorter one, or reach us at a@b.c or 1.';
  const w = await loadWidget('lvp', { answer: () => (fail ? { ok: false, error: line } : { reply: 'ok' }) });
  await settle();
  await w.say('too long');
  assert.equal(w.shown().at(-1), line);
  fail = false;
  await w.say('short');
  assert.deepEqual(w.sent.filter((s) => s.pathname === '/api/chat').at(-1).messages, [{ role: 'user', content: 'short' }]);

  // server not reachable at all
  const down = await loadWidget('lvp', { answer: () => { throw new Error('ECONNREFUSED'); } });
  await settle();
  await down.say('hi');
  assert.ok(down.shown().at(-1).endsWith(`or reach us at ${BRANDS.lvp.contact.email} or ${BRANDS.lvp.contact.phone}.`));
  assert.doesNotMatch(down.shown().join(), /ECONNREFUSED/);
});

test('a long chat keeps working: only the last 40 messages are sent', async () => {
  const w = await loadWidget('lvp', { answer: () => ({ reply: 'ok' }) });
  for (let i = 0; i < 35; i++) await w.say(`m${i}`);
  const last = w.sent.filter((s) => s.pathname === '/api/chat').at(-1).messages;
  assert.deepEqual([last.length, last.at(-1).content], [40, 'm34']);
});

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
