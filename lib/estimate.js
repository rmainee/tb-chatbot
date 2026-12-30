// lib/estimate.js — turn a product + quantity into a cost + shipping estimate,
// applying the guardrails the owner asked for.
//
// Model (matches the live store's cart, which only sells full boxes):
//   boxes  = amount / unitQty, rounded up
//   cost   = boxes * box price   (quantity price if the product has priceTiers)
//   weight = boxes * boxWeight   (shipping is looked up from this)
//   + a small order fee when the product cost is under the cutoff
// The fee, its cutoff and the shipping rates are per-store settings in brands.js.
//
// The bot may quote ONLY simple, single-product, domestic orders under the
// freight threshold. Everything else returns needsHuman:true with a reason, and
// the system prompt turns that into "let me connect you / email us".

import { findProduct } from './catalog.js';
import { quoteShipping, FREIGHT_THRESHOLD_LB } from './shipping.js';
import { costSettings } from '../brands.js';

const DISCLAIMER =
  'Estimate only — confirm with our team. They may be able to offer a better shipping rate or a bulk discount.';

// Full boxes needed for an amount, or null if the box size is unknown.
// The tiny subtraction stops float noise (110.00000000000001 / 10) adding a box.
export function fullBoxes(amount, perBox) {
  if (!(perBox > 0)) return null;
  return Math.ceil(amount / perBox - 1e-9);
}

// priceTiers uses Magento's own shape: [{ qty, price }], qty in boxes. The
// current feeds have no tiers, so lib/catalog.js never sets it yet.
function boxPriceFor(p, boxes) {
  const reached = (p.priceTiers || []).filter((t) => boxes >= t.qty).map((t) => t.price);
  return Math.min(p.boxPrice, ...reached);
}

function smallOrderFee(productCost, { smallOrderFee: fee, smallOrderCutoff: cutoff }) {
  if (!(fee > 0) || productCost >= cutoff) return { smallOrderFee: 0 };
  return { smallOrderFee: fee,
    smallOrderFeeNote: `Orders under $${cutoff} of product pay a $${fee} small order fee. Any total here already includes it — tell the customer.` };
}

export async function estimateOrder(slug, { productQuery, squareFeet, pieces }) {
  return quoteProduct(await findProduct(slug, productQuery), { squareFeet, pieces }, costSettings(slug));
}

export function quoteProduct(p, { squareFeet, pieces }, settings) {
  if (!p) {
    return { found: false, reason: 'product_not_found',
      message: 'No matching product found. Ask the customer to confirm the product name, or offer to connect them with a person.' };
  }

  // Which base unit does this product use?
  let amount = null;
  let unit = null;
  if (p.unitType === 'sqft') { amount = num(squareFeet); unit = 'sqft'; }
  else if (p.unitType === 'ct') { amount = num(pieces); unit = 'piece'; }
  else {
    return { found: true, needsHuman: true, product: p.name, url: p.url, reason: 'unknown_unit',
      message: 'This product is not sold by a unit the bot can quote. Defer to a human.' };
  }

  if (amount == null || amount <= 0) {
    return { found: true, needClarify: true, product: p.name, unit, reason: 'need_amount',
      message: unit === 'sqft'
        ? 'Ask the customer how many square feet they need.'
        : 'Ask the customer how many pieces they need.' };
  }

  const boxes = fullBoxes(amount, p.unitQty);
  if (boxes == null || p.boxPrice == null) {
    return { found: true, needsHuman: true, product: p.name, url: p.url, unit, amount, reason: 'box_size_unknown',
      message: `Box size or price is unknown. Tell the customer the ${unit} amount only — do NOT guess a number of boxes or a cost. Defer to a human.` };
  }

  const boxPrice = boxPriceFor(p, boxes);
  const productCost = round2(boxes * boxPrice);
  const totalWeight = p.boxWeight != null ? round2(boxes * p.boxWeight) : null;

  // Everything we know about the order, whether or not we can quote shipping.
  const order = {
    found: true,
    product: p.name,
    url: p.url,
    unit,
    amount,
    boxes,
    amountPerBox: p.unitQty,
    amountInFullBoxes: round2(boxes * p.unitQty),
    boxPrice,
    productCost,
    totalWeightLb: totalWeight,
    ...smallOrderFee(productCost, settings),
  };
  if (boxes > 1 && !p.priceTiers?.length) {
    order.priceNote = 'Uses the single-box price. The store may charge less per box at this quantity; our team can confirm.';
  }

  // --- guardrails ---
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