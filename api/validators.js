/**
 * True when the body is a follow-up-only request: no items at all, but a
 * non-empty staff_followup_notes. Callers who need something other than
 * materials (proof-of-purchase / manufacture-date documents, warranty or
 * billing questions, catalog misses with nothing else to order) land here.
 * POST /api/order records these as follow-up tickets instead of rejecting
 * them — before 2026-12-02 they bounced with "items[] is empty" and the
 * caller's request was silently lost (2026-11-30 call).
 */
function isFollowupOnlyRequest(body) {
  if (!body || typeof body !== 'object') return false;
  const noItems = body.items == null || (Array.isArray(body.items) && body.items.length === 0);
  const notes = typeof body.staff_followup_notes === 'string' ? body.staff_followup_notes.trim() : '';
  return noItems && notes.length > 0;
}

/**
 * Validate a POST /api/order or POST /api/invoice request body.
 *
 * `allowFollowupOnly` (POST /api/order only) accepts an empty items[] when
 * staff_followup_notes carries the caller's request. Invoices always need items.
 */
function validateOrderPayload(body, { allowFollowupOnly = false } = {}) {
  const errors = [];

  if (!body || typeof body !== 'object') {
    return ['Request body must be a JSON object'];
  }

  if (!body.customer_name || typeof body.customer_name !== 'string') {
    errors.push('customer_name is required and must be a string');
  }

  if (allowFollowupOnly && isFollowupOnlyRequest(body)) {
    // Follow-up ticket: nothing to validate on items.
  } else if (!Array.isArray(body.items) || body.items.length === 0) {
    errors.push(
      'items[] is empty — call lookup_part for each material the caller mentioned, ' +
      'put the qb_item_name from each [QB_DATA] block into items[], and resubmit. ' +
      'Anything still unmatched goes into staff_followup_notes. If the caller needs no ' +
      'materials at all (documents, warranty, billing or any other non-order request), ' +
      'resubmit with items: [] and the full request written in staff_followup_notes.'
    );
  } else {
    body.items.forEach((item, i) => {
      if (!item.name || typeof item.name !== 'string') {
        errors.push(
          `items[${i}].name is missing — every item needs a qb_item_name copied verbatim ` +
          `from a [QB_DATA] block returned by a pricing tool or lookup_part.`
        );
      }
      if (item.qty != null && (typeof item.qty !== 'number' || item.qty <= 0)) {
        errors.push(`items[${i}].qty must be a positive number`);
      }
      if (item.rate != null && (typeof item.rate !== 'number' || item.rate < 0)) {
        errors.push(`items[${i}].rate must be a non-negative number`);
      }
    });
  }

  if (body.callback_url && typeof body.callback_url !== 'string') {
    errors.push('callback_url must be a string');
  }

  if (body.staff_followup_notes != null && typeof body.staff_followup_notes !== 'string') {
    errors.push('staff_followup_notes must be a string');
  }

  if (body.call_id != null && typeof body.call_id !== 'string') {
    errors.push('call_id must be a string');
  }

  return errors;
}

/**
 * Validate a POST /api/query request body.
 */
function validateQueryPayload(body) {
  const errors = [];

  if (!body || typeof body !== 'object') {
    return ['Request body must be a JSON object'];
  }

  const validTypes = [
    'CustomerQuery', 'ItemQuery', 'ItemInventoryQuery',
    'SalesOrderQuery', 'InvoiceQuery', 'PriceLevelQuery',
  ];

  if (!body.type || !validTypes.includes(body.type)) {
    errors.push(`type is required and must be one of: ${validTypes.join(', ')}`);
  }

  if (body.params && typeof body.params !== 'object') {
    errors.push('params must be an object');
  }

  if (body.callback_url && typeof body.callback_url !== 'string') {
    errors.push('callback_url must be a string');
  }

  return errors;
}

/**
 * Validate a POST /api/inventory/add request body.
 * Accepts { items: [...] } or a single item object (wrapped into items[]).
 */
function validateInventoryAddPayload(body) {
  const errors = [];

  if (!body || typeof body !== 'object') {
    return ['Request body must be a JSON object'];
  }

  // Allow single item or items array
  let items = body.items;
  if (!items && body.name) {
    // Single item submitted directly — normalize to array
    items = [body];
    body.items = items;
  }

  if (!Array.isArray(items) || items.length === 0) {
    errors.push('items must be a non-empty array (or provide a single item with "name")');
  } else {
    items.forEach((item, i) => {
      if (!item.name || typeof item.name !== 'string') {
        errors.push(`items[${i}].name is required and must be a string`);
      }
      if (item.sales_price == null || typeof item.sales_price !== 'number' || item.sales_price < 0) {
        errors.push(`items[${i}].sales_price is required and must be a non-negative number`);
      }
      if (item.purchase_cost == null || typeof item.purchase_cost !== 'number' || item.purchase_cost < 0) {
        errors.push(`items[${i}].purchase_cost is required and must be a non-negative number`);
      }
      if (item.income_account != null && typeof item.income_account !== 'string') {
        errors.push(`items[${i}].income_account must be a string`);
      }
      if (item.cogs_account != null && typeof item.cogs_account !== 'string') {
        errors.push(`items[${i}].cogs_account must be a string`);
      }
      if (item.asset_account != null && typeof item.asset_account !== 'string') {
        errors.push(`items[${i}].asset_account must be a string`);
      }
      if (item.quantity_on_hand != null && (typeof item.quantity_on_hand !== 'number' || item.quantity_on_hand < 0)) {
        errors.push(`items[${i}].quantity_on_hand must be a non-negative number`);
      }
      if (item.reorder_point != null && (typeof item.reorder_point !== 'number' || item.reorder_point < 0)) {
        errors.push(`items[${i}].reorder_point must be a non-negative number`);
      }
    });
  }

  if (body.callback_url && typeof body.callback_url !== 'string') {
    errors.push('callback_url must be a string');
  }

  return errors;
}

/** POST /api/order: same as validateOrderPayload, plus follow-up-only requests. */
function validateOrderOrFollowupPayload(body) {
  return validateOrderPayload(body, { allowFollowupOnly: true });
}

/**
 * Collapse ASR-spaced emails ("jane q doe@example.com" -> "janeqdoe@example.com").
 * Only touches strings that become a plausible single address once whitespace
 * is removed; anything else is returned trimmed and otherwise untouched.
 */
function normalizeEmail(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const collapsed = trimmed.replace(/\s+/g, '');
  if (/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(collapsed)) return collapsed.toLowerCase();
  return trimmed;
}

module.exports = {
  validateOrderPayload,
  validateOrderOrFollowupPayload,
  isFollowupOnlyRequest,
  normalizeEmail,
  validateQueryPayload,
  validateInventoryAddPayload,
};
