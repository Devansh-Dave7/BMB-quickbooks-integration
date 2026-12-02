const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const config = require('../config');

let db;

function getDb() {
  if (db) return db;

  // Ensure data directory exists
  const dataDir = path.dirname(config.dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  db = new DatabaseSync(config.dbPath);

  // Enable WAL mode for better concurrent read performance
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');

  initTables(db);
  migrateSchema(db);
  return db;
}

function initTables(db) {
  db.exec(`
    -- Pending QBXML requests waiting for next sync
    CREATE TABLE IF NOT EXISTS request_queue (
      id TEXT PRIMARY KEY,
      priority INTEGER DEFAULT 10,
      type TEXT NOT NULL,
      qbxml TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      callback_url TEXT,
      metadata TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      sent_at TEXT,
      completed_at TEXT
    );

    -- Cached inventory from QB
    CREATE TABLE IF NOT EXISTS inventory_cache (
      list_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      full_name TEXT,
      sku TEXT,
      description TEXT,
      qty_on_hand REAL DEFAULT 0,
      qty_on_order REAL DEFAULT 0,
      qty_on_sales_order REAL DEFAULT 0,
      sales_price REAL,
      cost REAL,
      item_type TEXT,
      is_active INTEGER DEFAULT 1,
      raw_data TEXT,
      synced_at TEXT DEFAULT (datetime('now'))
    );

    -- Cached customers from QB
    CREATE TABLE IF NOT EXISTS customer_cache (
      list_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      full_name TEXT,
      company_name TEXT,
      phone TEXT,
      email TEXT,
      balance REAL DEFAULT 0,
      credit_limit REAL,
      terms TEXT,
      is_active INTEGER DEFAULT 1,
      billing_address TEXT,
      shipping_address TEXT,
      raw_data TEXT,
      synced_at TEXT DEFAULT (datetime('now'))
    );

    -- Cached price levels from QB
    CREATE TABLE IF NOT EXISTS price_level_cache (
      list_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      level_type TEXT,
      fixed_percentage REAL,
      per_item_data TEXT,
      raw_data TEXT,
      synced_at TEXT DEFAULT (datetime('now'))
    );

    -- Responses from QB for orders/invoices created
    CREATE TABLE IF NOT EXISTS order_responses (
      id TEXT PRIMARY KEY,
      queue_id TEXT,
      type TEXT,
      txn_id TEXT,
      txn_number TEXT,
      customer_name TEXT,
      total REAL,
      status TEXT DEFAULT 'created',
      callback_url TEXT,
      callback_sent INTEGER DEFAULT 0,
      raw_response TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Sync log for debugging
    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket TEXT,
      event TEXT,
      request_type TEXT,
      detail TEXT,
      call_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Per-Retell-call record of lookup_part hits. Used by the create_quickbooks_order
    -- gate to require that any material-line qb_item_name actually came from a
    -- lookup_part call earlier in the same call_id (rather than Sophia fabricating it).
    -- Auto-match still rescues fabricated names but logs a warning + forces
    -- staff_followup_notes (see Fix 3). Rows are pruned after 14 days.
    CREATE TABLE IF NOT EXISTS call_lookup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT NOT NULL,
      qb_item_name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'lookup_part',
      search_query TEXT,
      sales_price REAL,
      rank INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Follow-up-only requests from Sophia: callers who need a human but no
    -- materials (documents, warranty / billing questions, catalog misses).
    -- No QB transaction is created; ops works these from Slack and
    -- GET /api/followups. Kept indefinitely (low volume, audit trail).
    CREATE TABLE IF NOT EXISTS followup_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT,
      customer_name TEXT,
      company_name TEXT,
      customer_phone TEXT,
      customer_email TEXT,
      notes TEXT NOT NULL,
      is_urgent INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_followup_created
      ON followup_requests(created_at);

    -- Pricing metadata (static product info, joined with inventory_cache for live QB prices)
    CREATE TABLE IF NOT EXISTS pricing_metadata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      qb_item_name TEXT NOT NULL,
      tonnage REAL,
      seer2 REAL,
      tier TEXT,
      efficiency_tier TEXT,
      ahri_ref TEXT,
      outdoor_model TEXT,
      indoor_model TEXT,
      outdoor_price REAL,
      indoor_price REAL,
      csv_price REAL,
      condenser_dims TEXT,
      airhandler_dims TEXT,
      electrical TEXT,
      heat_kit_type TEXT,
      voltage_specs TEXT,
      warranty_level TEXT,
      warranty_program TEXT,
      labor_years INTEGER,
      parts_years INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_price_level_name
      ON price_level_cache(name COLLATE NOCASE);

    -- Indexes for common queries
    CREATE INDEX IF NOT EXISTS idx_queue_status_priority
      ON request_queue(status, priority, created_at);

    CREATE INDEX IF NOT EXISTS idx_inventory_name
      ON inventory_cache(name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_inventory_sku
      ON inventory_cache(sku COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_customer_name
      ON customer_cache(name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_customer_phone
      ON customer_cache(phone);

    CREATE INDEX IF NOT EXISTS idx_order_responses_queue
      ON order_responses(queue_id);

    CREATE INDEX IF NOT EXISTS idx_sync_log_ticket
      ON sync_log(ticket, created_at);

    CREATE INDEX IF NOT EXISTS idx_pm_category
      ON pricing_metadata(category);

    CREATE INDEX IF NOT EXISTS idx_pm_cat_tonnage
      ON pricing_metadata(category, tonnage);

    CREATE INDEX IF NOT EXISTS idx_pm_qb_name
      ON pricing_metadata(qb_item_name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_pm_outdoor_model
      ON pricing_metadata(outdoor_model COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_pm_indoor_model
      ON pricing_metadata(indoor_model COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_clh_call_id
      ON call_lookup_history(call_id, qb_item_name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_clh_created
      ON call_lookup_history(created_at);
  `);
}

function migrateSchema(db) {
  const cols = db.prepare("PRAGMA table_info('customer_cache')").all();
  const colNames = cols.map((c) => c.name);

  if (!colNames.includes('price_level_list_id')) {
    db.exec("ALTER TABLE customer_cache ADD COLUMN price_level_list_id TEXT");
  }
  if (!colNames.includes('price_level_name')) {
    db.exec("ALTER TABLE customer_cache ADD COLUMN price_level_name TEXT");
  }

  // Fix 1 migration: sync_log.call_id lets us cross-reference audit events with the
  // Retell call that produced them. New tables get the column from CREATE TABLE
  // above; existing deploys need this ALTER.
  const syncCols = db.prepare("PRAGMA table_info('sync_log')").all().map((c) => c.name);
  if (!syncCols.includes('call_id')) {
    db.exec("ALTER TABLE sync_log ADD COLUMN call_id TEXT");
  }

  // Identity soft-check (2026-09-10): the QB primary contact (FirstName /
  // LastName on CustomerRet) was only ever stored inside raw_data. Promote
  // it to columns so order-time checks and diagnostics can read it without
  // parsing JSON per row, and backfill from raw_data on the first boot.
  let contactColsAdded = false;
  if (!colNames.includes('contact_first_name')) {
    db.exec("ALTER TABLE customer_cache ADD COLUMN contact_first_name TEXT");
    contactColsAdded = true;
  }
  if (!colNames.includes('contact_last_name')) {
    db.exec("ALTER TABLE customer_cache ADD COLUMN contact_last_name TEXT");
    contactColsAdded = true;
  }
  if (contactColsAdded) {
    const n = backfillContactNames(db);
    if (n > 0) console.log(`[SCHEMA] Backfilled contact names on ${n} cached customers`);
  }
}

/**
 * Populate contact_first_name / contact_last_name from raw_data for rows
 * that have neither set. Idempotent; safe to re-run. Only string values are
 * taken — xml2js can hand back objects for oddly-shaped nodes.
 */
function backfillContactNames(db) {
  const res = db.prepare(`
    UPDATE customer_cache
    SET contact_first_name = CASE WHEN json_type(raw_data, '$.FirstName') = 'text'
                                  THEN json_extract(raw_data, '$.FirstName') END,
        contact_last_name  = CASE WHEN json_type(raw_data, '$.LastName') = 'text'
                                  THEN json_extract(raw_data, '$.LastName') END
    WHERE raw_data IS NOT NULL AND json_valid(raw_data)
      AND contact_first_name IS NULL AND contact_last_name IS NULL
      AND (json_type(raw_data, '$.FirstName') = 'text' OR json_type(raw_data, '$.LastName') = 'text')
  `).run();
  return Number(res.changes || 0);
}

function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

module.exports = { getDb, closeDb, backfillContactNames };
