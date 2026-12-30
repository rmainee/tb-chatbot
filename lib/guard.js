// lib/guard.js — shared by every POST route: the line a customer sees when
// something goes wrong, and the per-visitor limit. Error details belong in the
// server log, never in a reply.

import { BRANDS } from '../brands.js';

export const MAX_MESSAGE = 4000; // characters in one customer message

// The store comes from the body, or from the page's Origin when the body wasn't
// read. If neither says, no contact is given, so no store shows another's.
function contactFor(req) {
  const slug = req.body?.brand;
  const origin = String(req.headers.origin || '').replace('://www.', '://');
  const brand = (Object.hasOwn(BRANDS, String(slug)) && BRANDS[slug])
    || Object.values(BRANDS).find((b) => b.domain.replace('://www.', '://') === origin);
  return brand ? `, or reach us at ${brand.contact.email} or ${brand.contact.phone}` : '';
}

/** Answer with a friendly line that ends in the store's email and phone. */
export function sorry(req, res, status, line) {
  return res.status(status).json({ ok: false, error: `${line}${contactFor(req)}.` });
}

export const tooLong = (text) => String(text ?? '').length > MAX_MESSAGE;

const WINDOW_MS = 10 * 60 * 1000;
let warned = false;

/**
 * At most `max` POSTs per visitor per 10 minutes, for one route.
 * req.ip is the address nginx saw (see `trust proxy` in server.js), so a made-up
 * X-Forwarded-For doesn't help.
 * ponytail: counts live in memory and all reset together; use a shared store if
 * this ever runs as more than one process.
 */
export function limit(max) {
  const hits = new Map(); // ip -> POSTs in this window
  setInterval(() => hits.clear(), WINDOW_MS).unref();
  return (req, res, next) => {
    if (req.method !== 'POST') return next();
    // Everyone looks like 127.0.0.1 if nginx doesn't pass the address on. One
    // shared limit would lock out every shopper, so skip it and say so.
    if (/^(::1|(::ffff:)?127\.)/.test(req.ip || '')) {
      if (!warned) console.warn('[limit] OFF: requests arrive as 127.0.0.1. nginx must set X-Forwarded-For.');
      warned = true;
      return next();
    }
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    if (n <= max) return next();
    if (n === max + 1) console.warn(`[limit] ${req.path}: ${req.ip} passed ${max} in 10 minutes`);
    return sorry(req, res, 429, "That's a lot in a short time. Please try again in a few minutes");
  };
}
