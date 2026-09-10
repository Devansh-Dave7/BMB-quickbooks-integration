/**
 * Caller identity soft-check (Option A, shipped 2026-09-10).
 *
 * Every phone-identified caller is asked who Sophia is speaking with. At
 * order time we compare that claimed name against the QuickBooks customer's
 * primary contact (FirstName / LastName on the CustomerRet, cached as
 * customer_cache.contact_first_name / contact_last_name).
 *
 * This is a SOFT check by design: BMB accounts carry one contact, while
 * multi-person shops have several legitimate callers. A mismatch therefore
 * never blocks the order — it appends an IDENTITY line to the
 * STAFF FOLLOWUP NEEDED memo prefix so ops verifies authorization before
 * fulfilling, and it logs an `identity_mismatch` event with the call_id.
 *
 * Incident that motivated it: 2026-08-24 call_af9ab582 phone-matched to
 * CASH ACCOUNT COASTAL COMFORT, caller identified as "Chris Anthony", QB
 * contact on file is "Jon Spillers". Nothing checked or flagged.
 *
 * Never expose the on-file contact name to the voice layer — Sophia asks,
 * she never tells. The order/pricing responses carry only a status string
 * and a boolean; the name goes to the QB memo and the audit log only.
 */

// Common nickname -> canonical first name. Prefix matching (min 3 chars,
// see tokensMatch) already covers Chris/Christopher, Dan/Daniel, Matt/Matthew,
// Jon/Jonathan, Steve/Steven, Will/William, etc. — this map is for the
// diminutives that share no prefix with the formal name.
const NICKNAMES = {
  mike: 'michael', mikey: 'michael', mick: 'michael',
  bill: 'william', billy: 'william',
  bob: 'robert', bobby: 'robert', rob: 'robert',
  jim: 'james', jimmy: 'james',
  joe: 'joseph', joey: 'joseph',
  rick: 'richard', ricky: 'richard', rich: 'richard', dick: 'richard',
  tony: 'anthony',
  dave: 'david',
  tom: 'thomas', tommy: 'thomas',
  nick: 'nicholas',
  andy: 'andrew', drew: 'andrew',
  ted: 'edward', ed: 'edward', eddie: 'edward',
  larry: 'lawrence',
  jack: 'john', johnny: 'john',
  hank: 'henry',
  chuck: 'charles', charlie: 'charles',
  liz: 'elizabeth', beth: 'elizabeth', betty: 'elizabeth',
  kate: 'katherine', katie: 'katherine', kathy: 'katherine',
  peggy: 'margaret', maggie: 'margaret',
  jerry: 'gerald',
  ray: 'raymond',
  frank: 'francis',
  gene: 'eugene',
  fred: 'frederick',
  ron: 'ronald', ronnie: 'ronald',
  don: 'donald', donnie: 'donald',
  ken: 'kenneth', kenny: 'kenneth',
  al: 'albert',
  sam: 'samuel', sammy: 'samuel',
  ben: 'benjamin', benny: 'benjamin',
  jeff: 'jeffrey',
  greg: 'gregory',
  steve: 'steven',
  pat: 'patrick',
  tim: 'timothy',
  alex: 'alexander',
  chris: 'christopher',
  josh: 'joshua',
  jake: 'jacob',
  danny: 'daniel',
  matt: 'matthew',
};

// Tokens in account names that say nothing about WHO the caller is.
const ACCOUNT_STOPWORDS = new Set([
  'cash', 'account', 'llc', 'inc', 'co', 'corp', 'corporation', 'company',
  'the', 'and', 'of', 'hvac', 'air', 'ac', 'heating', 'cooling', 'heat',
  'services', 'service', 'solutions', 'systems', 'mechanical', 'contractors',
  'contracting', 'enterprises', 'group', 'maintenance', 'repair',
]);

/**
 * Lowercase, strip accents/punctuation, split into name tokens of 2+ chars.
 */
function nameTokens(str) {
  if (str == null) return [];
  return String(str)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/[\s'-]+/)
    .filter((t) => t.length >= 2);
}

function canonical(token) {
  return NICKNAMES[token] || token;
}

/**
 * Two name tokens "match" when they are equal, share a canonical form via
 * the nickname map, or one is a 3+ char prefix of the other (Jon/Jonathan).
 */
function tokensMatch(a, b) {
  if (a === b) return true;
  const ca = canonical(a);
  const cb = canonical(b);
  if (ca === cb) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 3 && long.startsWith(short)) return true;
  const [cshort, clong] = ca.length <= cb.length ? [ca, cb] : [cb, ca];
  if (cshort.length >= 3 && clong.startsWith(cshort)) return true;
  return false;
}

function anyTokenOverlap(tokensA, tokensB) {
  for (const a of tokensA) {
    for (const b of tokensB) {
      if (tokensMatch(a, b)) return true;
    }
  }
  return false;
}

function normalizeWhole(str) {
  return nameTokens(str).join(' ');
}

/**
 * The primary-contact name on a cached QB customer row. Prefers the
 * contact_* columns (populated by upsertCustomer + the schema backfill) and
 * falls back to parsing raw_data for rows cached before those columns
 * existed. Returns null when QB has no contact on file (~20% of BMB accounts).
 */
function contactNameOf(customer) {
  if (!customer) return null;
  let first = customer.contact_first_name;
  let last = customer.contact_last_name;
  if (!first && !last && customer.raw_data) {
    try {
      const raw = typeof customer.raw_data === 'string'
        ? JSON.parse(customer.raw_data)
        : customer.raw_data;
      if (raw && typeof raw === 'object') {
        if (typeof raw.FirstName === 'string') first = raw.FirstName;
        if (typeof raw.LastName === 'string') last = raw.LastName;
      }
    } catch {
      /* raw_data unparseable — treat as no contact */
    }
  }
  const name = [first, last].filter((s) => s && String(s).trim()).join(' ').trim();
  return name || null;
}

/**
 * Work out what name the caller gave from an /api/order or /api/invoice
 * payload. first_name + last_name win (these are what Sophia records when
 * she asks who she's speaking with). customer_name is used only when it is
 * not simply the company name echoed back — n8n's Build Order Payload sets
 * customer_name = person || company, so an empty person collapses to the
 * company and must not be mistaken for a claimed personal name.
 */
function resolveClaimedName(body) {
  if (!body) return null;
  const person = [body.first_name, body.last_name]
    .filter((s) => s && String(s).trim())
    .join(' ')
    .trim();
  if (person) return person;

  const cn = body.customer_name ? String(body.customer_name).trim() : '';
  if (!cn) return null;
  const company = body.company_name ? String(body.company_name).trim() : '';
  if (company && normalizeWhole(cn) === normalizeWhole(company)) return null;
  return cn;
}

/**
 * Compare a claimed caller name against the matched QB customer.
 *
 * @returns {{
 *   status: 'no_customer'|'no_claim'|'no_contact'|'match'|'mismatch',
 *   claimed_name: string|null,
 *   contact_name: string|null,
 *   matched_via: 'contact'|'account_name'|null,
 * }}
 */
function checkCallerIdentity({ claimedName, customer }) {
  const result = {
    status: 'no_customer',
    claimed_name: claimedName || null,
    contact_name: null,
    matched_via: null,
  };
  if (!customer) return result;

  result.contact_name = contactNameOf(customer);

  const claimedTokens = nameTokens(claimedName);
  if (claimedTokens.length === 0) {
    result.status = 'no_claim';
    return result;
  }

  // The "claimed name" is literally the account name (legacy payloads that
  // send customer_name = QB account) — there is no person to verify.
  const claimedNorm = claimedTokens.join(' ');
  for (const field of ['name', 'full_name', 'company_name']) {
    if (customer[field] && normalizeWhole(customer[field]) === claimedNorm) {
      result.status = 'no_claim';
      return result;
    }
  }

  if (!result.contact_name) {
    result.status = 'no_contact';
    return result;
  }

  if (anyTokenOverlap(claimedTokens, nameTokens(result.contact_name))) {
    result.status = 'match';
    result.matched_via = 'contact';
    return result;
  }

  // Sole-proprietor accounts are often named after the owner ("Mikey's
  // Maintenance"); if the caller's name is in the account name, accept it.
  const accountTokens = [];
  for (const field of ['name', 'full_name', 'company_name']) {
    for (const t of nameTokens(customer[field])) {
      if (!ACCOUNT_STOPWORDS.has(t)) accountTokens.push(t);
    }
  }
  if (anyTokenOverlap(claimedTokens, accountTokens)) {
    result.status = 'match';
    result.matched_via = 'account_name';
    return result;
  }

  result.status = 'mismatch';
  return result;
}

/**
 * The memo line ops sees. ASCII only — escXml coerces non-ASCII, but there
 * is no reason to lean on it here.
 */
function formatIdentityNote(check) {
  return `IDENTITY: caller identified as "${check.claimed_name}"; ` +
    `contact on file is "${check.contact_name}" - verify authorization`;
}

module.exports = {
  nameTokens,
  tokensMatch,
  contactNameOf,
  resolveClaimedName,
  checkCallerIdentity,
  formatIdentityNote,
};
