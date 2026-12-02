const { getDb } = require('./schema');

/**
 * Record a follow-up-only request (no QB transaction). Returns the new row id.
 */
function recordFollowup({
  call_id = null, customer_name = null, company_name = null,
  customer_phone = null, customer_email = null, notes, is_urgent = false,
}) {
  const db = getDb();
  const result = db.prepare(`
    INSERT INTO followup_requests
      (call_id, customer_name, company_name, customer_phone, customer_email, notes, is_urgent)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    call_id || null,
    customer_name || null,
    company_name || null,
    customer_phone || null,
    customer_email || null,
    String(notes).trim(),
    is_urgent ? 1 : 0
  );
  return Number(result.lastInsertRowid);
}

/**
 * Most recent follow-up requests, newest first.
 */
function getRecentFollowups(limit = 50) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM followup_requests ORDER BY id DESC LIMIT ?
  `).all(limit);
}

module.exports = {
  recordFollowup,
  getRecentFollowups,
};
