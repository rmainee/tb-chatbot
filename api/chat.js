// POST /api/chat
// Body: { messages: [{role, content}, ...], brand?: "tilesbay" }
// Returns: { reply: string, contact: {name, email, phone} | null }, or
// { ok: false, error } where error is a line that can be shown to the customer.
//
// Runs the Claude tool-use loop: model -> tool_use -> execute -> tool_result -> model
// until the model returns a final text response. The `brand` slug scopes the
// system prompt, product feed, pricing, and contact info to the right store.
//
// Warehouse context: on each request we resolve the visitor's approximate
// location from their IP and inject the full warehouse list + nearest match
// into the system prompt. The prompt tells the model to keep this quiet
// unless the customer asks about pickup / shipping origin / their nearest
// location. Lookups are cached per IP in lib/geoip.js, so this is cheap.

import { config } from 'dotenv';
config({ path: '.env.local' });

import Anthropic from '@anthropic-ai/sdk';
import { buildSystemPrompt } from '../lib/system-prompt.js';
import { TOOLS, executeTool } from '../lib/tools.js';
import { getBrand } from '../brands.js';
import { geoLookup } from '../lib/geoip.js';
import { getAllWarehouses, findNearest } from '../lib/warehouses.js';
import { sorry, tooLong } from '../lib/guard.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MAX_ITERATIONS = 6;
const MAX_MESSAGES = 60;  // the widget sends its last 40, so a shopper never gets here
const MAX_REPLY = 8000;   // characters; our own replies stop well before this (max_tokens)
const MODEL = process.env.CHAT_MODEL || 'claude-haiku-4-5-20251001';

async function callWithRetry(fn, maxAttempts = 4) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const retriable = err?.status === 529 || err?.status === 429 || err?.status >= 500;
      if (!retriable || attempt === maxAttempts) throw err;
      const delay = Math.min(1000 * 2 ** (attempt - 1), 4000);
      console.log(`Anthropic ${err.status}, retry ${attempt}/${maxAttempts - 1} in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const { messages, brand: brandSlug } = req.body || {};
    // Plain text only: anything else in here was not sent by the widget.
    const sent = (Array.isArray(messages) ? messages : [])
      .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map(({ role, content }) => ({ role, content: role === 'user' ? content : content.slice(0, MAX_REPLY) }));
    const start = sent.findIndex((m) => m.role === 'user'); // Claude needs a customer message first
    if (start === -1) return sorry(req, res, 400, "We didn't get your message. Please type it again");
    if (sent.length > MAX_MESSAGES) {
      return sorry(req, res, 400, 'This chat has become too long for me to follow. Please refresh the page to start a new one');
    }
    if (sent.some((m) => m.role === 'user' && tooLong(m.content))) {
      return sorry(req, res, 400, 'That message is too long for me to read. Please send a shorter one');
    }

    const brand = getBrand(brandSlug);

    // Resolve visitor's approximate location and nearest warehouse. Fully
    // best-effort: any failure just means the prompt is built without
    // warehouse context and the bot proceeds normally.
    let nearestWarehouse = null;
    try {
      const geo = await geoLookup(req.ip);
      if (geo && geo.lat != null && geo.lng != null) {
        nearestWarehouse = findNearest(geo.lat, geo.lng);
      }
    } catch (e) {
      console.log('[chat] geo lookup failed:', e.message);
    }
    const allWarehouses = getAllWarehouses();

    const systemPrompt = buildSystemPrompt(brand, { nearestWarehouse, allWarehouses });
    const ctx = { brand: brand.slug };

    const conversation = sent.slice(start);
    let capturedContact = null; // set if the model calls capture_contact_info this turn

    for (let round = 0; round < MAX_ITERATIONS; round++) {
      const response = await callWithRetry(() =>
        client.messages.create({
          model: MODEL,
          max_tokens: 1024,
          system: systemPrompt,
          tools: TOOLS,
          messages: conversation,
        })
      );

      if (response.stop_reason !== 'tool_use') {
        if (response.stop_reason !== 'end_turn') {
          console.warn(`[chat] (${brand.slug}) reply ended early: ${response.stop_reason}`);
        }
        const text = response.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .replace(/\[\[[^\]]*\]?$/, '') // a [[TAG]] cut off halfway
          .trim();
        if (!text) throw new Error(`empty reply, stop_reason ${response.stop_reason}`);
        return res.status(200).json({ reply: text, contact: capturedContact });
      }

      conversation.push({ role: 'assistant', content: response.content });
      const toolResults = [];
      for (const block of response.content.filter((b) => b.type === 'tool_use')) {
        console.log(`[tool] (${brand.slug}) ${block.name}(${JSON.stringify(block.input)})`);
        try {
          const result = await executeTool(block.name, block.input, ctx);
          console.log(`[tool] ${block.name} result:`, JSON.stringify(result).slice(0, 400));
          if (block.name === 'capture_contact_info' && result && result.ok && result.captured) {
            capturedContact = result.captured;
          }
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: JSON.stringify(result),
          });
        } catch (err) {
          console.error(`[tool] ${block.name} ERROR:`, err);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            // The model may repeat this to the customer, so no error text here.
            content: "This isn't working right now. Tell the customer you can't check it at the moment and offer to connect them with a person.",
            is_error: true,
          });
        }
      }
      conversation.push({ role: 'user', content: toolResults });
    }

    throw new Error(`still calling tools after ${MAX_ITERATIONS} rounds`);
  } catch (err) {
    console.error('chat error:', err);
    return sorry(req, res, 500, "I'm having trouble answering right now. Please try again in a moment");
  }
}
