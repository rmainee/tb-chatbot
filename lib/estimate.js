// lib/estimate.js — turn a product + quantity into a cost + shipping estimate,
// applying the guardrails the owner asked for.
//
// Model (the same sum as the live product page's own calculator). A "sale unit"
// is what one price buys: a box, a single piece, or one sqft. See lib/store.js.
//   quantity = amount / what one unit covers, rounded up
//   cost     = quantity * unit price   (quantity price once a tier is reached)
//   weight   = quantity * unit weight  (shipping is looked up from this)
//   + a small order fee when the product cost is under the cutoff
// The fee, its cutoff and the shipping rates are per-store settings in brands.js.
//
// The bot may quote ONLY simple, single-product, domestic orders under the
// freight threshold. Everything else returns needsHuman:true with a reason, and
// the system prompt turns that into "let me connect you / email us".

import { findProduct, saleUnit, StoreUnavailable } from './store.js';
import { quoteShipping, FREIGHT_THRESHOLD_LB } from './shipping.js';
import { costSettings } from '../brands.js';

const DISCLAIMER =
  'Estimate only — confirm with our team. They may be able to offer a better shipping rate or a bulk discount.';

const PRICE_LABEL = { box: 'pricePerBox', piece: 'pricePerPiece', sqft: 'pricePerSqft' };

// Whole boxes (or other sale units) for an amount, or null if the size is unknown.
// The tiny subtraction stops float noise (110.00000000000001 / 10) adding a box.
export function fullBoxes(amount, perBox) {
  if (!(perBox > 0)) return null;
  return Math.ceil(amount / perBox - 1e-9);
}

// priceTiers: [{ qty, price }], qty in sale units (boxes, for boxed products).
function unitPriceFor(p, quantity) {
  const reached = p.priceTiers.filter((t) => quantity >= t.qty).map((t) => t.price);
  return Math.min(p.price, ...reached);
}

function smallOrderFee(productCost, { smallOrderFee: fee, smallOrderCutoff: cutoff }) {
  if (!(fee > 0) || productCost >= cutoff) return { smallOrderFee: 0 };
  return { smallOrderFee: fee,
    smallOrderFeeNote: `Orders under $${cutoff} of product pay a $${fee} small order fee. Any total here already includes it — tell the customer.` };
}

export async function estimateOrder(slug, { productQuery, squareFeet, pieces }) {
  try {
    const p = await findProduct(slug, productQuery);
    return quoteProduct(p, p && await saleUnit(slug, p), { squareFeet, pieces }, costSettings(slug));
  } catch (e) {
    if (!(e instanceof StoreUnavailable)) throw e;
    return { found: false, needsHuman: true, reason: 'store_unavailable',
      message: 'The store is not answering, so the price cannot be checked right now. Say that plainly, do NOT state any price, and offer to connect the customer with a person.' };
  }
}

export function quoteProduct(p, unit, { squareFeet, pieces }, settings) {
  if (!p) {
    return { found: false, reason: 'product_not_found',
      message: 'No matching product found. Ask the customer to confirm the product name or code, or offer to connect them with a person.' };
  }
  const about = { found: true, product: p.name, code: p.code, url: p.url };

  if (!unit || p.price == null) {
    return { ...about, needsHuman: true, reason: 'unit_unknown',
      message: 'It is not confirmed whether the price is per box or per piece. Do NOT state a price, a cost or a number of boxes. Defer to a human.' };
  }

  const amount = num(unit.per === 'sqft' ? squareFeet : pieces);
  if (amount == null || amount <= 0) {
    return { ...about, needClarify: true, unit: unit.per, reason: 'need_amount',
      message: unit.per === 'sqft'
        ? 'Ask the customer how many square feet they need.'
        : 'This product is sold by count, not area. Ask the customer how many pieces they need.' };
  }

  const quantity = fullBoxes(amount, unit.covers);
  const unitPrice = unitPriceFor(p, quantity);
  const productCost = round2(quantity * unitPrice);
  const totalWeight = unit.weight != null ? round2(quantity * unit.weight) : null;

  // Everything we know about the order, whether or not we can quote shipping.
  const order = {
    ...about,
    unit: unit.per,
    amount,
    soldBy: unit.soldBy,
    quantity,
    boxes: unit.soldBy === 'box' ? quantity : undefined,
    amountPerBox: unit.soldBy === 'box' ? unit.covers : undefined,
    amountCovered: round2(quantity * unit.covers),
    [PRICE_LABEL[unit.soldBy]]: unitPrice, // named, or the model calls a box price "per sqft"
    productCost,
    totalWeightLb: totalWeight,
    ...smallOrderFee(productCost, settings),
  };
  if (unit.soldBy === 'box' && order.amountCovered > amount) {
    order.roundingNote = `Boxes can't be split, so ${amount} was rounded up to ${quantity} full ${quantity === 1 ? 'box' : 'boxes'}. Say only that. No allowance for waste or cuts is included, so don't say or suggest there is one.`;
  }
  if (!p.inStock) order.stockNote = 'The store lists this product as OUT OF STOCK. Tell the customer and offer a person.';

  // --- guardrails ---
  if (p.mustShipFreight) {
    return { ...order, needsHuman: true, reason: 'freight',
      message: 'This product always ships as freight. Do NOT quote a shipping price. Tell the customer it ships as freight and offer to connect them with a person for an accurate freight quote.' };
  }
  if (totalWeight == null) {
    return { ...order, needsHuman: true, reason: 'weight_unknown',
      message: 'Shipping weight is not available for this product. Give the product price if useful, but defer the shipping quote to a human.' };
  }
  if (totalWeight > FREIGHT_THRESHOLD_LB) {
    return { ...order, needsHuman: true, reason: 'freight',
      message: 'This order ships as a freight/pallet shipment, which needs special handling equipment to unload — do NOT quote a shipping price. Tell the customer plainly why (freight/pallet shipment, needs special equipment, so an exact cost can\'t be calculated here) and offer to connect them with a person for an accurate freight quote.' };
  }

  const shipping = quoteShipping(totalWeight, settings.ratesFile);
  if (shipping == null) {
    return { ...order, needsHuman: true, reason: 'no_rate', message: 'No shipping rate available for this weight. Defer to a human.' };
  }

  return {
    ...order,
    needsHuman: false,
    shipping,
    estimatedTotal: round2(productCost + shipping + (order.smallOrderFee || 0)),
    disclaimer: DISCLAIMER,
  };
}

function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(/,/g, '').trim());
  return isNaN(n) ? null : n;
}
function round2(n) { return Math.round(n * 100) / 100; }