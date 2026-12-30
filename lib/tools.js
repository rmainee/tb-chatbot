// lib/tools.js — tool definitions exposed to Claude, plus their handlers.
//
// Product data comes live from the brand's own store (lib/store.js). If the store
// doesn't answer, nothing is priced and the model offers a person instead.
//
// executeTool takes a ctx = { brand } so every call is scoped to the right
// storefront (products, pricing, contact all come from that brand).

import { findProducts, saleUnit, StoreUnavailable } from './store.js';
import { estimateOrder, fullBoxes } from './estimate.js';

export const TOOLS = [
  {
    name: 'search_products',
    description:
      'Search this store\'s product catalog. Use whenever the customer asks for recommendations, mentions a style/color/material/size/use case, or gives a product code or SKU. Returns live products with code (MPN), sku, name, price with its unit, sold_by (box, piece or sqft), box size, price_per_box, quantity_prices, thickness, stock and URL. For a code/SKU lookup, pass it as the query directly.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Material, style, color, shape, finish, product code, or SKU to search for.' },
        limit: { type: 'integer', description: 'Max results. Default 6, max 12.', default: 6 },
        min_thickness_cm: { type: 'number', description: 'Minimum thickness in centimeters. ONLY set this if the customer specified a thickness requirement. Only confirmed matches are returned. If there are none, products whose thickness the store doesn\'t list come back marked thickness: "unconfirmed". Never estimate or infer thickness yourself.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'calculate_tile_coverage',
    description:
      'Calculate how much tile a customer needs for a room: total square footage with a waste factor, plus how many boxes when the box size is known. Use whenever the customer gives room dimensions or asks "how much do I need". Pass sqft_per_box from search_products if it returned one; otherwise leave it out and give the customer square feet only.',
    input_schema: {
      type: 'object',
      properties: {
        room_length_ft: { type: 'number', description: 'Room length in feet.' },
        room_width_ft: { type: 'number', description: 'Room width in feet.' },
        sqft_per_box: { type: 'number', description: 'Square feet per box, exactly as returned by search_products. Omit if unknown — never guess.' },
        waste_factor: { type: 'number', description: 'Waste as a decimal. Default 0.10; use 0.15 for diagonal/herringbone.', default: 0.1 },
      },
      required: ['room_length_ft', 'room_width_ft'],
    },
  },
  {
    name: 'estimate_order_cost',
    description:
      'Estimate product cost PLUS shipping for a SINGLE product and a given quantity. Use when the customer asks "how much will it cost", "what\'s shipping", or "total for X sqft". Provide the product code and the amount (square_feet for tile/flooring sold by area, or pieces for trim and other items sold by count). The tool applies shipping rules and will tell you when an order is too large/complex to quote — in that case, do NOT invent a number; offer to connect them with a person. Always present the result as an estimate and mention a human can check for discounts.',
    input_schema: {
      type: 'object',
      properties: {
        product: { type: 'string', description: 'Product code from search_products (best), or the exact product name.' },
        square_feet: { type: 'number', description: 'Square feet the customer wants (for area-based products).' },
        pieces: { type: 'number', description: 'Number of pieces (for items sold each / by count).' },
      },
      required: ['product'],
    },
  },
  {
    name: 'capture_contact_info',
    description:
      'Save the customer\'s name, email, and phone number once you have collected them, so our team can follow up. Call this the moment you have all three — don\'t wait, and don\'t just repeat the info back in text without calling this tool. Only call it once per conversation; if the customer corrects a detail later, call it again with the updated values.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Customer's full name." },
        email: { type: 'string', description: "Customer's email address." },
        phone: { type: 'string', description: "Customer's phone number." },
      },
      required: ['name', 'email', 'phone'],
    },
  },
];

async function searchProducts(brand, { query, limit = 6, min_thickness_cm: minCm }) {
  const max = Math.min(limit, 12);
  // The store can't filter by thickness, so read more results and filter here.
  let found = await findProducts(brand, query, minCm > 0 ? 50 : max);
  let unconfirmed = false;
  if (minCm > 0) {
    const confirmed = found.filter((p) => p.thicknessCm >= minCm);
    unconfirmed = !confirmed.length;
    found = unconfirmed ? found.filter((p) => p.thicknessCm == null) : confirmed;
  }
  found = found.slice(0, max);
  if (!found.length) {
    return { products: [], count: 0,
      note: 'No matching products found. Ask the customer to rephrase, or offer to connect them with a person / share the contact page.' };
  }
  const units = await Promise.all(found.map((p) => saleUnit(brand, p)));
  const products = found.map((p, i) => publicProduct(p, units[i]));
  if (!unconfirmed) return { products, count: products.length };
  return {
    products: products.map((p) => ({ ...p, thickness: 'unconfirmed' })),
    count: products.length,
    thickness_note: 'These match the search, but their thickness is NOT confirmed. Tell the customer that plainly and offer to connect them with a person who can confirm it.',
  };
}

// What the model sees. Without a confirmed unit it gets no price at all.
function publicProduct(p, unit) {
  const priced = unit && p.price != null;
  const boxed = priced && unit.soldBy === 'box';
  return {
    code: p.code,                  // product code / MPN — the identifier we prefer
    sku: p.sku,                    // separate internal SKU
    name: p.name,
    url: p.url,
    price: priced ? Math.round((p.price / unit.covers) * 100) / 100 : null,
    price_unit: priced ? `/${unit.per}` : undefined,
    price_note: priced ? undefined : 'Price not confirmed. Do NOT state one; share the product link or offer a person.',
    sold_by: priced ? unit.soldBy : undefined,
    sqft_per_box: p.sqftPerBox ?? undefined,
    pieces_per_box: p.piecesPerBox ?? undefined,
    price_per_box: boxed ? p.price : undefined,
    price_per_piece: priced && unit.soldBy === 'piece' ? p.price : undefined,
    // price per sale unit (box, piece or sqft: see sold_by) from that many units up
    quantity_prices: priced && p.priceTiers.length ? p.priceTiers.map((t) => ({ from: t.qty, price: t.price })) : undefined,
    thickness: p.thickness || undefined,
    size: p.size || undefined,
    material: p.material || undefined,
    color: p.color || undefined,
    finish: p.finish || undefined,
    in_stock: p.inStock,
  };
}

// Handler dispatch. ctx = { brand }
export async function executeTool(name, input, ctx = {}) {
  const brand = ctx.brand || 'tilesbay';

  switch (name) {
    case 'search_products':
      try {
        return await searchProducts(brand, input);
      } catch (e) {
        if (!(e instanceof StoreUnavailable)) throw e;
        return {
          products: [],
          count: 0,
          unavailable: true,
          note: 'The store is not answering, so products and prices cannot be checked right now. Say that plainly, do NOT state any price, and offer to connect the customer with a person.',
        };
      }

    case 'calculate_tile_coverage': {
      const { room_length_ft, room_width_ft } = input;
      const wasteFactor = input.waste_factor == null ? 0.1 : input.waste_factor;
      const baseSqft = room_length_ft * room_width_ft;
      const totalSqftNeeded = baseSqft * (1 + wasteFactor);
      const result = {
        room_area_sqft: +baseSqft.toFixed(2),
        waste_factor_percent: wasteFactor * 100,
        total_sqft_to_order: +totalSqftNeeded.toFixed(2),
      };
      const sqftPerBox = input.sqft_per_box;
      const boxesNeeded = fullBoxes(totalSqftNeeded, sqftPerBox);
      if (boxesNeeded == null) {
        return { ...result, note: 'Box size unknown. Give the customer the square feet only — do NOT state or guess a number of boxes.' };
      }
      return {
        ...result,
        sqft_per_box: sqftPerBox,
        boxes_to_order: boxesNeeded,
        note: `${baseSqft.toFixed(0)} sqft + ${(wasteFactor * 100).toFixed(0)}% waste = ${totalSqftNeeded.toFixed(0)} sqft = ${boxesNeeded} boxes (at ${sqftPerBox} sqft/box).`,
      };
    }

    case 'estimate_order_cost':
      return estimateOrder(brand, {
        productQuery: input.product,
        squareFeet: input.square_feet,
        pieces: input.pieces,
      });

    case 'capture_contact_info': {
      const name = String(input.name || '').trim();
      const email = String(input.email || '').trim();
      const phone = String(input.phone || '').trim();
      if (!email) return { ok: false, error: 'email is required' };
      // The actual work (Zammad enrichment) happens client-side via the
      // widget calling /api/chat-ticket with action:'contact' — this tool's
      // job is just to get clean, validated structured data out of the
      // model's turn. api/chat.js reads this tool_use block directly and
      // surfaces it in the response as `contact` for the widget to send on.
      return { ok: true, captured: { name, email, phone } };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}