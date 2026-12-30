// server.js — Express entry point for the multi-brand chatbot backend.
//
// One backend serves all 9 storefronts. Each site loads the same widget.js with
// a data-brand attribute; the widget fetches its brand config from
// /api/brand-config and sends { brand } with every /api/chat request.

import { config } from 'dotenv';
config({ path: '.env.local' });

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

import handler from './api/chat.js';
import leaveMessageHandler from './api/leave-message.js';
import rateHandler from './api/rate.js';
import chatTicketHandler from './api/chat-ticket.js';
import uploadHandler from './api/upload.js';
import agentAliasHandler from './api/agent-alias.js';
import { publicBrandConfig, brandOrigins } from './brands.js';
import { limit, sorry } from './lib/guard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1); // req.ip = the last X-Forwarded-For entry, the one nginx adds
app.use(express.static(path.join(__dirname, 'public')));

const ALLOWED = brandOrigins();
function corsFor(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
// The only place this is set, so all 9 stores can use every route, and the widget
// can also read a limit or size error.
app.use('/api', (req, res, next) => {
  corsFor(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), timestamp: new Date().toISOString() });
});

// Public per-brand config for the widget (accent color, header, greeting, contact).
app.get('/api/brand-config', (req, res) => {
  res.json(publicBrandConfig(req.query.brand));
});
app.get('/api/agent-alias', agentAliasHandler);

// limit(n) = n POSTs per visitor per 10 minutes. It runs before the body is read.
// One chat message makes 1 /api/chat call and up to 2 /api/chat-ticket calls. The
// numbers leave room for several shoppers behind one office or mobile address.
const json = express.json({ limit: '1mb' });
app.all('/api/chat', limit(60), json, handler);
app.all('/api/chat-ticket', limit(150), json, chatTicketHandler);
app.all('/api/leave-message', limit(10), json, leaveMessageHandler);
app.all('/api/rate', limit(20), json, rateHandler);
app.all('/api/upload', limit(20), express.json({ limit: '14mb' }), uploadHandler); // a 10 MB photo as base64

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') {
    return sorry(req, res, 413, req.path === '/api/upload'
      ? 'That photo is over 10 MB. Please send a smaller one'
      : 'That message is too long for us to read. Please send a shorter one');
  }
  // A body-parser error carries the request body, so log only its type.
  console.error(`[server] ${req.method} ${req.path}:`, err.type || err);
  return sorry(req, res, err.status || 500, 'Something went wrong on our side. Please try again in a moment');
});

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';

app.listen(PORT, HOST, () => {
  console.log(`Chatbot backend listening on http://${HOST}:${PORT}`);
  console.log(`  Health:       http://${HOST}:${PORT}/health`);
  console.log(`  Chat:         POST http://${HOST}:${PORT}/api/chat`);
  console.log(`  Brand config: http://${HOST}:${PORT}/api/brand-config?brand=tilesbay`);
});