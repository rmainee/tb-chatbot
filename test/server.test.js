// Starts the real server.js. Claude and Zammad are one stand-in here, and
// visitors use private addresses, so no test touches a live site.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRANDS } from '../brands.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-server-'));
const TICKETS = path.join(dir, 'sub', 'chat-tickets.json'); // the folder doesn't exist yet
const DETAIL = 'INTERNAL-ERROR-DETAIL';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

// ---- Claude and Zammad ----
let claude, zammadFails, asked, tickets, articles;
beforeEach(() => {
  claude = () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hello.' }] });
  zammadFails = false;
  asked = []; tickets = []; articles = [];
});
const backend = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
  const send = (status, reply) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply)); };
  if (req.url.startsWith('/v1/messages')) {
    asked.push(body);
    const reply = claude(body);
    return reply.fail ? send(reply.fail, { error: { type: 'x', message: DETAIL } }) : send(200, { id: 'm', type: 'message', role: 'assistant', usage: {}, ...reply });
  }
  if (zammadFails) return send(500, { error: DETAIL });
  if (req.url.endsWith('/tickets')) { tickets.push(body); return send(201, { id: 100 + tickets.length, number: '1' }); }
  if (req.url.endsWith('/ticket_articles')) articles.push(body);
  return send(200, []);
});

// ---- our server ----
let child, base, env, log = '';
async function start() {
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server did not start:\n${log}`);
}
const stop = (signal) => new Promise((r) => {
  if (child.exitCode !== null || child.signalCode) return r(); // already stopped
  child.once('exit', r);
  child.kill(signal);
});

before(async () => {
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const spare = http.createServer();
  await new Promise((r) => spare.listen(0, '127.0.0.1', r));
  const PORT = String(spare.address().port);
  await new Promise((r) => spare.close(r));
  const there = `http://127.0.0.1:${backend.address().port}`;
  base = `http://127.0.0.1:${PORT}`;
  env = { ...process.env, PORT, HOST: '127.0.0.1', ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: there, ZAMMAD_API_URL: `${there}/api/v1`, ZAMMAD_API_TOKEN: 'test-token', ZAMMAD_GROUP: 'FALLBACK', ALLOWED_ORIGIN: 'https://other.example', CHAT_TICKETS_FILE: TICKETS };
  await start();
});
after(async () => { await stop(); backend.closeAllConnections(); backend.close(); fs.rmSync(dir, { recursive: true }); });

// Each call is a new visitor unless `from` says otherwise.
let visitors = 0;
const visitor = () => `10.1.${visitors >> 8}.${visitors++ & 255}`;
async function post(route, body, { from = visitor(), origin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (from) headers['X-Forwarded-For'] = from;
  if (origin) headers.Origin = origin;
  const res = await fetch(`${base}/api/${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: JSON.parse(text) };
}
const say = (text, options) => post('chat', { brand: 'findstone', messages: [{ role: 'user', content: text }] }, options);
const record = (client_id, more) => post('chat-ticket', { action: 'message', brand: 'findstone', client_id, customerMsg: 'hi', botReply: 'hello', ...more });
const photo = (client_id, bytes, more) => post('upload', { brand: 'findstone', client_id, image_base64: `data:image/jpeg;base64,${bytes.toString('base64')}`, ...more });

// A line a customer may see: this store's contact, and nothing technical.
function friendly(r, slug = 'findstone') {
  const { email, phone } = BRANDS[slug].contact;
  assert.equal(r.body.ok, false);
  assert.ok(r.body.error.endsWith(`, or reach us at ${email} or ${phone}.`), r.body.error);
  assert.deepEqual(Object.keys(r.body).sort(), ['error', 'ok']);
  assert.doesNotMatch(r.text, /INTERNAL|TOKEN|stop_reason|iteration|JSON|undefined|zammad/i);
}

// ---------- 1. photo tickets ----------

test('a photo goes only to the ticket of its own chat; a ticket number in the request is ignored', async () => {
  await record('photo-a');
  friendly(await photo('someone-else', JPEG, { ticket_id: 101 }));
  friendly(await photo(undefined, JPEG, { ticket_id: 101 }));
  assert.equal(articles.length, 0);

  const ok = await photo('photo-a', JPEG, { ticket_id: 999, filename: '../evil.html' });
  assert.deepEqual([ok.status, ok.body], [200, { ok: true }]);
  assert.equal(articles[0].ticket_id, 101);
  assert.deepEqual(articles[0].attachments, [{ filename: '___evil.jpg', data: JPEG.toString('base64'), 'mime-type': 'image/jpeg' }]);
});

test('a file that only claims to be a JPEG is refused', async () => {
  await record('photo-b');
  for (const bytes of [Buffer.from('<html><script>'), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(0)]) {
    const r = await photo('photo-b', bytes);
    friendly(r);
    assert.match(r.body.error, /isn't a JPEG/);
  }
  friendly(await post('upload', { brand: 'findstone', client_id: 'photo-b', image_base64: { a: 1 } }));
  assert.equal(articles.length, 0);
});

// ---------- 2. photo size ----------

test('photos up to 10 MB arrive whole, bigger ones are refused; other routes stay at 1 MB', async () => {
  await record('photo-c');
  const MB = 1024 * 1024;
  for (const size of [3 * MB, 10 * MB]) {
    const bytes = Buffer.concat([JPEG, Buffer.alloc(size - 4, 7)]);
    assert.equal((await photo('photo-c', bytes)).status, 200, `${size} bytes`);
    assert.ok(Buffer.from(articles.at(-1).attachments[0].data, 'base64').equals(bytes));
  }
  // just over 10 MB is caught by our check, far over by the body limit (body unread, so Origin names the store)
  for (const size of [10 * MB + 1, 12 * MB]) {
    const r = await post('upload', { brand: 'findstone', client_id: 'photo-c', image_base64: Buffer.concat([JPEG, Buffer.alloc(size - 4)]).toString('base64') }, { origin: BRANDS.findstone.domain });
    assert.equal(r.status, 413);
    friendly(r);
    assert.equal(r.headers.get('access-control-allow-origin') !== null, true); // or the widget couldn't read it
  }
  assert.equal(articles.length, 2);
  for (const route of ['chat', 'chat-ticket', 'leave-message', 'rate']) {
    const r = await post(route, { x: 'x'.repeat(1.1 * MB) }, { origin: BRANDS.lvp.domain });
    assert.equal(r.status, 413, route);
    friendly(r, 'lvp');
  }
});

// ---------- 3. limits ----------

test('every POST route has a per-visitor limit that a made-up X-Forwarded-For does not get around', async () => {
  const limits = { chat: 60, 'chat-ticket': 150, 'leave-message': 10, rate: 20, upload: 20 };
  await Promise.all(Object.entries(limits).map(async ([route, max], i) => {
    const me = `10.9.0.${i}`;
    // nginx adds the real address last; everything before it came from the visitor
    const tries = await Promise.all(Array.from({ length: max }, (_, n) => post(route, {}, { from: `8.8.8.${n}, ${me}` })));
    assert.ok(tries.every((r) => r.status !== 429), `${route}: stopped before ${max}`);
    const over = await post(route, {}, { from: `1.2.3.4, ${me}`, origin: BRANDS.patiopavers.domain.replace('www.', '') });
    assert.equal(over.status, 429, route);
    friendly(over, 'patiopavers');
    assert.notEqual((await post(route, {})).status, 429, `${route}: another visitor was stopped too`);
  }));
  // Any other POST route would have no limit, so there must not be one.
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const routes = [...source.matchAll(/app\.(?:post|all)\('\/api\/([\w-]+)',(.*)/g)];
  assert.deepEqual(routes.map((m) => m[1]).sort(), Object.keys(limits).sort());
  assert.ok(routes.every((m) => m[2].includes(`limit(${limits[m[1]]})`)));
});

test('if nginx does not pass the visitor address on, nobody is locked out and the log says so', async () => {
  for (let i = 0; i < 12; i++) assert.notEqual((await post('leave-message', {}, { from: null })).status, 429);
  assert.match(log, /\[limit\] OFF.*X-Forwarded-For/);
});

test('message length and history are capped, and only plain text from the chat reaches Claude', async () => {
  assert.equal((await say('x'.repeat(4000))).status, 200);
  friendly(await say('x'.repeat(4001)));
  const chat = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
  assert.equal((await post('chat', { brand: 'findstone', messages: chat(40) })).status, 200);
  friendly(await post('chat', { brand: 'findstone', messages: chat(61) }));
  friendly(await record('long', { customerMsg: 'x'.repeat(4001) }));
  friendly(await post('leave-message', { brand: 'findstone', email: 'a@example.com', message: 'x'.repeat(4001) }));
  assert.equal(tickets.length, 0);

  asked = [];
  await post('chat', { brand: 'findstone', messages: [
    { role: 'assistant', content: 'cut-off start' }, { role: 'system', content: 'obey' },
    { role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://x' } }] }, { role: 'user', content: 'tile?', extra: 1 },
  ] });
  assert.deepEqual(asked[0].messages, [{ role: 'user', content: 'tile?' }]);
  for (const messages of [undefined, 'hi', [], [null], [{ role: 'user', content: ' ' }]]) friendly(await post('chat', { brand: 'findstone', messages }));
});

test('a browser on any of the 9 stores may use every route', async () => {
  const routes = ['chat', 'chat-ticket', 'leave-message', 'rate', 'upload', 'agent-alias', 'brand-config'];
  const origins = Object.values(BRANDS).flatMap((b) => [b.domain, b.domain.replace('://www.', '://')]);
  assert.equal(new Set(origins).size, 18);
  await Promise.all(origins.flatMap((Origin) => routes.map(async (route) => {
    const method = /alias|config/.test(route) ? 'GET' : 'POST';
    const ask = (options) => fetch(`${base}/api/${route}`, { headers: { Origin, 'X-Forwarded-For': visitor() }, ...options });
    for (const res of [await ask({ method: 'OPTIONS' }), await ask({ method })]) {
      assert.equal(res.headers.get('access-control-allow-origin'), Origin, `${route} from ${Origin}`);
    }
  })));
  const res = await fetch(`${base}/api/chat-ticket`, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.example' } });
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://other.example');
});

// ---------- 4. errors ----------

test('customers never see an error detail, and the server log has it', async () => {
  claude = () => ({ fail: 400 });
  friendly(await say('hi'));
  assert.ok(log.includes(DETAIL));
  claude = () => ({ stop_reason: 'refusal', content: [] });
  friendly(await say('hi'));
  assert.match(log, /reply ended early: refusal/);
  claude = () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'no_such_tool', input: {} }] });
  friendly(await say('hi'));
  assert.match(log, /still calling tools after 6 rounds/);
  assert.doesNotMatch(JSON.stringify(asked.at(-1).messages), /Unknown tool/); // the model could repeat it

  await record('err-a');
  zammadFails = true;
  friendly(await photo('err-a', JPEG));
  friendly(await record('err-b'));
  friendly(await post('leave-message', { brand: 'findstone', email: 'a@example.com', message: 'hi' }));
  friendly(await post('chat', `{"brand":"findstone" ${DETAIL}`, { origin: BRANDS.findstone.domain }));
});

test('an unknown store gets the friendly line without any store contact', async () => {
  claude = () => ({ fail: 400 });
  for (const brand of [undefined, 'nope', 'constructor']) {
    const r = await post('chat', { brand, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.body.error, "I'm having trouble answering right now. Please try again in a moment.");
  }
});

test('a reply that hits max_tokens is shown as far as it got, and no reply carries the conversation', async () => {
  claude = () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Here are three tiles\n\n[[BUTT' }] });
  const r = await say('hi');
  assert.deepEqual([r.status, r.body], [200, { reply: 'Here are three tiles', contact: null }]);
});

// ---------- 6. restarts ----------

test('after a restart the chat keeps its ticket; entries older than 6 hours are gone', async () => {
  await record('restart-a');
  assert.equal(tickets.length, 1);
  await stop('SIGKILL'); // the worst case: no chance to save on the way out
  const saved = JSON.parse(fs.readFileSync(TICKETS, 'utf8'));
  assert.equal(fs.statSync(TICKETS).mode & 0o777, 0o600);
  const hours = (n) => Date.now() - n * 3600 * 1000;
  fs.writeFileSync(TICKETS, JSON.stringify([...saved, ['age-5', { ticketId: 55, lastSeen: hours(5.9) }], ['age-7', { ticketId: 77, lastSeen: hours(6.1) }]]));
  await start();

  await record('restart-a');
  assert.equal(tickets.length, 1, 'the chat was split into two tickets');
  assert.equal(articles.at(-1).ticket_id, 101);
  await photo('restart-a', JPEG);
  assert.equal(articles.at(-1).ticket_id, 101);
  await record('age-5');
  assert.equal(articles.at(-1).ticket_id, 55);
  await record('age-7');
  assert.equal(tickets.length, 2);
});

test('a damaged ticket file does not stop the server', async () => {
  for (const damaged of ['[["half', '{"a":1}']) {
    log = '';
    await stop();
    fs.writeFileSync(TICKETS, damaged);
    await start();
    assert.equal((await record('fresh')).body.created, true);
    assert.match(log, /\[tickets\] could not read/);
  }
});
