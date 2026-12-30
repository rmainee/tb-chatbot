// POST /api/upload
// Body: { brand, client_id, image_base64, filename }
//
// Attaches a customer's JPEG to their own chat ticket in Zammad. The ticket is
// found only through client_id, which nobody else can guess. A ticket number in
// the request is ignored.

import { config } from 'dotenv';
config({ path: '.env.local' });
import { getTicketForClient } from './chat-ticket.js';
import { sorry } from '../lib/guard.js';

const ZAMMAD_API_URL = process.env.ZAMMAD_API_URL || 'http://localhost:8080/api/v1';
const ZAMMAD_API_TOKEN = process.env.ZAMMAD_API_TOKEN || '';

const MAX_SIZE = 10 * 1024 * 1024; // 10 MB

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Token token=${ZAMMAD_API_TOKEN}`,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    if (!ZAMMAD_API_TOKEN) throw new Error('ZAMMAD_API_TOKEN is not set');

    const { client_id, image_base64, filename } = req.body || {};

    const photo = Buffer.from(String(image_base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
    if (photo[0] !== 0xff || photo[1] !== 0xd8 || photo[2] !== 0xff) { // how every JPEG starts
      return sorry(req, res, 400, "That file isn't a JPEG photo. Please send a JPEG");
    }
    if (photo.length > MAX_SIZE) {
      return sorry(req, res, 413, 'That photo is over 10 MB. Please send a smaller one');
    }

    const ticketId = getTicketForClient(client_id);
    if (!ticketId) {
      return sorry(req, res, 400, 'Please send us a chat message first, then the photo');
    }

    // Always .jpg, so a file named .html can't open as a web page for an agent.
    const name = String(filename || 'photo').replace(/\.[^.]*$/, '').replace(/[^\w-]/g, '_').slice(0, 60);

    const r = await fetch(`${ZAMMAD_API_URL}/ticket_articles`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        ticket_id: ticketId,
        subject: 'Photo attachment',
        body: 'Customer sent a photo.',
        content_type: 'text/html',
        type: 'web',
        internal: false,
        sender: 'Customer',
        attachments: [{ filename: `${name}.jpg`, data: photo.toString('base64'), 'mime-type': 'image/jpeg' }],
      }),
    });
    if (!r.ok) throw new Error(`Zammad ${r.status} ${(await r.text()).slice(0, 200)}`);

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('upload error:', err);
    return sorry(req, res, 500, "We couldn't add your photo. Please try again in a moment");
  }
}
