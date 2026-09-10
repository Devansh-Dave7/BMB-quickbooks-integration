/**
 * Caller identity soft-check — Option A (2026-09-10).
 *
 * Incident: 2026-08-24 call_af9ab582 phone-matched to CASH ACCOUNT COASTAL
 * COMFORT (904-380-1322). The caller identified as "Chris Anthony"; the QB
 * primary contact on file is "Jon Spillers". Nothing checked or flagged and
 * the order went through under the dealer's account.
 *
 * Contract:
 *   - phone-matched + name matches contact (token overlap, nicknames,
 *     prefixes)            -> no flag
 *   - phone-matched + name mismatch -> STILL 202, IDENTITY line at the front
 *     of the memo (STAFF FOLLOWUP NEEDED prefix), identity_flagged: true,
 *     identity_mismatch event logged with call_id
 *   - no contact on file (~20% of BMB accounts) -> no flag
 *   - the on-file contact name never appears in the API response
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { config, setupTestDb, teardownTestDb, clearAllTables, makeRequest } = require('./_setup');
const express = require('express');
const apiRoutes = require('../api/routes');
const cache = require('../db/cache');
const { getDb, backfillContactNames } = require('../db/schema');
const identity = require('../api/identity');

const API_KEY = config.apiKey;

const COASTAL = {
  listId: 'C-COASTAL',
  name: 'CASH ACCOUNT COASTAL COMFORT',
  fullName: 'CASH ACCOUNT COASTAL COMFORT',
  companyName: 'Coastal Comfort',
  phone: '904-380-1322',
  firstName: 'Jon',
  lastName: 'Spillers',
  isActive: true,
  rawData: { ListID: 'C-COASTAL', FirstName: 'Jon', LastName: 'Spillers' },
};

const BMB = {
  listId: 'C-BMB',
  name: 'BMB Enterprises',
  fullName: 'BMB Enterprises',
  companyName: 'BMB Enterprises',
  phone: '904-880-7925',
  isActive: true,
  rawData: { ListID: 'C-BMB' },
};

function seedWidget() {
  cache.upsertInventoryItem({
    listId: 'LID-WGT', name: 'Widget A', fullName: 'Widget A',
    sku: 'WA-100', salesPrice: 10, qtyOnHand: 50, isActive: true,
  });
}

function latestQueued(type) {
  return getDb().prepare(
    'SELECT qbxml, metadata FROM request_queue WHERE type = ? ORDER BY rowid DESC LIMIT 1'
  ).get(type);
}

function eventsNamed(event) {
  return getDb().prepare('SELECT * FROM sync_log WHERE event = ? ORDER BY id ASC').all(event);
}

describe('identity.checkCallerIdentity semantics', () => {
  const coastalRow = {
    name: COASTAL.name, full_name: COASTAL.fullName, company_name: COASTAL.companyName,
    contact_first_name: 'Jon', contact_last_name: 'Spillers',
  };

  it('flags the Coastal Comfort incident (Chris Anthony vs Jon Spillers)', () => {
    const r = identity.checkCallerIdentity({ claimedName: 'Chris Anthony', customer: coastalRow });
    assert.equal(r.status, 'mismatch');
    assert.equal(r.contact_name, 'Jon Spillers');
  });

  it('first name alone matches the full contact ("Jon" ~ "Jon Spillers")', () => {
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Jon', customer: coastalRow }).status, 'match');
    assert.equal(identity.checkCallerIdentity({ claimedName: 'jon spillers', customer: coastalRow }).status, 'match');
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Spillers', customer: coastalRow }).status, 'match');
  });

  it('prefix and nickname forms match (Jonathan, Mike/Michael, Bill/William)', () => {
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Jonathan Spillers', customer: coastalRow }).status, 'match');
    const mikeRow = { name: 'Acme', contact_first_name: 'Michael', contact_last_name: 'Carter' };
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Mike', customer: mikeRow }).status, 'match');
    const billRow = { name: 'Acme', contact_first_name: 'William', contact_last_name: 'Smith' };
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Bill Smith', customer: billRow }).status, 'match');
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Bill', customer: billRow }).status, 'match');
  });

  it('a different person is a mismatch even with a shared short token', () => {
    const row = { name: 'Acme', contact_first_name: 'Ed', contact_last_name: 'Jones' };
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Al Baker', customer: row }).status, 'mismatch');
  });

  it('no contact on file -> no_contact (never flagged)', () => {
    const r = identity.checkCallerIdentity({ claimedName: 'Chris Anthony', customer: { name: 'BMB Enterprises' } });
    assert.equal(r.status, 'no_contact');
    assert.equal(r.contact_name, null);
  });

  it('falls back to raw_data FirstName/LastName for pre-migration rows', () => {
    const row = { name: 'X', raw_data: JSON.stringify({ FirstName: 'Christopher', LastName: 'Lee' }) };
    const r = identity.checkCallerIdentity({ claimedName: 'Chris', customer: row });
    assert.equal(r.status, 'match');
    assert.equal(r.contact_name, 'Christopher Lee');
  });

  it('claimed name equal to the account name is no_claim, not a mismatch', () => {
    assert.equal(
      identity.checkCallerIdentity({ claimedName: 'Cash Account Coastal Comfort', customer: coastalRow }).status,
      'no_claim'
    );
    assert.equal(
      identity.checkCallerIdentity({ claimedName: 'Coastal Comfort', customer: coastalRow }).status,
      'no_claim'
    );
    assert.equal(identity.checkCallerIdentity({ claimedName: '', customer: coastalRow }).status, 'no_claim');
  });

  it('owner-named accounts accept the owner even when contact differs', () => {
    const row = {
      name: "Cash Account Mikey's Maintenance", full_name: "Cash Account Mikey's Maintenance",
      company_name: "Cash Account-Mikey's Maintenance",
      contact_first_name: 'Sandra', contact_last_name: 'Ortiz',
    };
    const r = identity.checkCallerIdentity({ claimedName: 'Mike', customer: row });
    assert.equal(r.status, 'match');
    assert.equal(r.matched_via, 'account_name');
    // generic account words never count as a person match
    assert.equal(identity.checkCallerIdentity({ claimedName: 'Cash', customer: row }).status, 'mismatch');
  });

  it('resolveClaimedName prefers first/last, ignores a company echoed as customer_name', () => {
    assert.equal(identity.resolveClaimedName({
      customer_name: 'Chris Anthony', first_name: 'Chris', last_name: 'Anthony', company_name: 'Coastal Comfort',
    }), 'Chris Anthony');
    assert.equal(identity.resolveClaimedName({ customer_name: 'Coastal Comfort', company_name: 'Coastal Comfort' }), null);
    assert.equal(identity.resolveClaimedName({ customer_name: 'Chris Anthony' }), 'Chris Anthony');
    assert.equal(identity.resolveClaimedName({}), null);
  });

  it('formats the ops memo line in ASCII', () => {
    const note = identity.formatIdentityNote({ claimed_name: 'Chris Anthony', contact_name: 'Jon Spillers' });
    assert.equal(note, 'IDENTITY: caller identified as "Chris Anthony"; contact on file is "Jon Spillers" - verify authorization');
    assert.ok(/^[\x00-\x7F]*$/.test(note));
  });
});

describe('contact name storage (cache + migration backfill)', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());
  beforeEach(() => clearAllTables());

  it('upsertCustomer stores parser-supplied firstName/lastName as contact columns', () => {
    cache.upsertCustomer(COASTAL);
    const row = cache.getCustomer(COASTAL.name);
    assert.equal(row.contact_first_name, 'Jon');
    assert.equal(row.contact_last_name, 'Spillers');
  });

  it('upsertCustomer falls back to rawData FirstName/LastName', () => {
    cache.upsertCustomer({ ...COASTAL, firstName: undefined, lastName: undefined });
    const row = cache.getCustomer(COASTAL.name);
    assert.equal(row.contact_first_name, 'Jon');
    assert.equal(row.contact_last_name, 'Spillers');
  });

  it('customers without a contact keep NULL columns', () => {
    cache.upsertCustomer(BMB);
    const row = cache.getCustomer('BMB Enterprises');
    assert.equal(row.contact_first_name, null);
    assert.equal(row.contact_last_name, null);
  });

  it('backfillContactNames populates from raw_data only where both columns are NULL', () => {
    cache.upsertCustomer(COASTAL);
    cache.upsertCustomer(BMB);
    cache.upsertCustomer({
      ...COASTAL, listId: 'C-OBJ', name: 'Odd Node Co', fullName: 'Odd Node Co',
      firstName: undefined, lastName: undefined,
      rawData: { FirstName: { _: 'weird', $: {} }, LastName: 'Only' },
    });
    const db = getDb();
    db.exec('UPDATE customer_cache SET contact_first_name = NULL, contact_last_name = NULL');

    const changed = backfillContactNames(db);
    assert.equal(changed, 2);

    const coastal = cache.getCustomer(COASTAL.name);
    assert.equal(coastal.contact_first_name, 'Jon');
    assert.equal(coastal.contact_last_name, 'Spillers');

    const odd = cache.getCustomer('Odd Node Co');
    assert.equal(odd.contact_first_name, null); // non-text node skipped
    assert.equal(odd.contact_last_name, 'Only');

    const bmb = cache.getCustomer('BMB Enterprises');
    assert.equal(bmb.contact_first_name, null);

    // idempotent
    assert.equal(backfillContactNames(db), 0);
  });
});

describe('order-time identity soft check (/api/order, /api/invoice)', () => {
  let server;
  let port;

  before(async () => {
    setupTestDb();
    const app = express();
    app.use(express.json());
    app.use('/api', apiRoutes);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    teardownTestDb();
  });

  beforeEach(() => {
    clearAllTables();
    seedWidget();
    cache.upsertCustomer(COASTAL);
    cache.upsertCustomer(BMB);
  });

  function coastalOrder(overrides = {}) {
    return {
      customer_name: 'Chris Anthony',
      first_name: 'Chris',
      last_name: 'Anthony',
      company_name: 'Coastal Comfort',
      customer_phone: '+19043801322',
      call_id: 'call_identity_test',
      items: [{ name: 'Widget A', qty: 1, rate: 10 }],
      ...overrides,
    };
  }

  it('phone-matched + mismatched name -> 202, IDENTITY memo, identity_flagged, event logged', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder(),
    });
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.status, 'queued');
    assert.equal(res.body.identity_flagged, true);
    assert.equal(res.body.identity_check, 'mismatch');
    assert.equal(res.body.resolved_customer, COASTAL.fullName);
    // identity-only note must NOT read as "items noted for follow-up" to Sophia
    assert.equal(res.body.staff_followup_recorded, undefined);
    // the on-file contact name never reaches the voice layer
    assert.ok(!JSON.stringify(res.body).includes('Spillers'));

    const q = latestQueued('SalesOrderAdd');
    assert.ok(q, 'order was queued');
    assert.ok(q.qbxml.includes('STAFF FOLLOWUP NEEDED: IDENTITY: caller identified as &quot;Chris Anthony&quot;; contact on file is &quot;Jon Spillers&quot; - verify authorization'), q.qbxml);

    const events = eventsNamed('identity_mismatch');
    assert.equal(events.length, 1);
    assert.equal(events[0].call_id, 'call_identity_test');
    const detail = JSON.parse(events[0].detail);
    assert.equal(detail.context, 'order_creation');
    assert.equal(detail.matched_on, 'phone');
    assert.equal(detail.claimed_name, 'Chris Anthony');
    assert.equal(detail.contact_name, 'Jon Spillers');
    assert.equal(detail.phone, '9043801322');
  });

  it('mismatch with existing item notes -> both in memo, staff_followup_recorded stays true', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder({ staff_followup_notes: '2 silver 4-inch flex bags' }),
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_flagged, true);
    assert.equal(res.body.staff_followup_recorded, true);
    const q = latestQueued('SalesOrderAdd');
    assert.ok(q.qbxml.includes('STAFF FOLLOWUP NEEDED: 2 silver 4-inch flex bags; IDENTITY: caller identified as'), q.qbxml);
  });

  it('phone-matched + matching name (first name only) -> no flag, clean memo', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder({ customer_name: 'Jon', first_name: 'Jon', last_name: '' }),
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_flagged, undefined);
    assert.equal(res.body.identity_check, 'match');
    assert.equal(res.body.staff_followup_recorded, undefined);
    const q = latestQueued('SalesOrderAdd');
    assert.ok(!q.qbxml.includes('IDENTITY'));
    assert.ok(!q.qbxml.includes('STAFF FOLLOWUP'));
    assert.equal(eventsNamed('identity_mismatch').length, 0);
    assert.equal(eventsNamed('identity_check').length, 1);
  });

  it('phone-matched + full matching name -> no flag', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder({ customer_name: 'Jon Spillers', first_name: 'Jon', last_name: 'Spillers' }),
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_check, 'match');
    assert.equal(res.body.identity_flagged, undefined);
  });

  it('customer with no contact on file -> no flag (no_contact)', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder({
        customer_name: 'Chris Anthony', company_name: 'BMB Enterprises', customer_phone: '+19048807925',
      }),
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_check, 'no_contact');
    assert.equal(res.body.identity_flagged, undefined);
    assert.ok(!latestQueued('SalesOrderAdd').qbxml.includes('IDENTITY'));
  });

  it('legacy payload with customer_name = QB account and no person -> no flag (no_claim)', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: { customer_name: COASTAL.name, items: [{ name: 'Widget A', qty: 1, rate: 10 }] },
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_check, 'no_claim');
    assert.equal(res.body.identity_flagged, undefined);
  });

  it('no customer match at all -> no identity fields', async () => {
    const res = await makeRequest(port, 'POST', '/api/order', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder({ customer_name: 'Nobody Known', first_name: 'Nobody', last_name: 'Known', company_name: 'Unknown LLC', customer_phone: '+15550000000' }),
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.identity_check, undefined);
    assert.equal(res.body.identity_flagged, undefined);
  });

  it('/api/invoice applies the same soft check', async () => {
    const res = await makeRequest(port, 'POST', '/api/invoice', {
      headers: { 'x-api-key': API_KEY },
      body: coastalOrder(),
    });
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.identity_flagged, true);
    assert.equal(res.body.identity_check, 'mismatch');
    assert.ok(!JSON.stringify(res.body).includes('Spillers'));
    const q = latestQueued('InvoiceAdd');
    assert.ok(q.qbxml.includes('IDENTITY: caller identified as &quot;Chris Anthony&quot;'), q.qbxml);
    const events = eventsNamed('identity_mismatch');
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0].detail).context, 'invoice_creation');
  });

  it('GET /api/pricing/_/resolve-customer exposes contact_name + identity_check for diagnostics', async () => {
    const res = await makeRequest(port, 'GET',
      '/api/pricing/_/resolve-customer?phone=%2B19043801322&customer=Chris%20Anthony',
      { headers: { 'x-api-key': API_KEY } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.lookup.matched_customer.matched_on, 'phone');
    assert.equal(res.body.lookup.matched_customer.contact_name, 'Jon Spillers');
    assert.equal(res.body.lookup.identity_check, 'mismatch');
    assert.equal(res.body.lookup.identity_flagged, true);

    const ok = await makeRequest(port, 'GET',
      '/api/pricing/_/resolve-customer?phone=%2B19043801322&customer=Jon',
      { headers: { 'x-api-key': API_KEY } });
    assert.equal(ok.body.lookup.identity_check, 'match');
    assert.equal(ok.body.lookup.identity_flagged, false);

    const noPerson = await makeRequest(port, 'GET',
      '/api/pricing/_/resolve-customer?phone=%2B19043801322',
      { headers: { 'x-api-key': API_KEY } });
    assert.equal(noPerson.body.lookup.identity_check, undefined);
    assert.equal(noPerson.body.lookup.matched_customer.contact_name, 'Jon Spillers');
  });

  it('GET /api/pricing/:category customer block never carries the contact name', async () => {
    const res = await makeRequest(port, 'GET',
      '/api/pricing/heat_pump?phone=%2B19043801322&customer=Chris%20Anthony',
      { headers: { 'x-api-key': API_KEY } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.customer.matched_on, 'phone');
    assert.ok(!JSON.stringify(res.body).includes('Spillers'));
  });
});
