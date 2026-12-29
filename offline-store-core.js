// POS offline store: a local SQLite database (better-sqlite3) used by the desktop app so the POS can keep
// taking TAKEAWAY orders while the internet is down, and sync them to the backend once it is back.
//
// The renderer never runs SQL. It calls one of the named operations in OPERATIONS below through
// window.fyndyneOffline.call(name, args) (preload.js -> ipcMain "offline-store" -> call()).
//
// Tables
//   app_meta            key/value: terminal id, bill counter, menu pull times, KOT printer settings
//   cache_categories    menu categories pulled from the server (read-only copy)
//   cache_products      menu products pulled from the server (read-only copy)
//   local_orders        orders taken on this PC while offline
//   local_order_items   their line items
//   outbox              queue of orders still to be sent to the server (one row per order)
//   cache_images        menu images (product/category photos) as BLOBs, shown when the URL can not be loaded
//
// Money in local_orders / local_order_items is stored as INTEGER paise so local totals never drift;
// the outbox payload keeps the exact rupee amounts that are sent to the API.
//
// No customer phone numbers, emails or auth tokens are stored here - the file is not encrypted.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const Database = require("better-sqlite3");

const DB_FILE = "fyndyne-offline.db";
const SCHEMA_VERSION = 3;

/** synced orders are kept only for the day they were synced, then removed (unsynced orders are never removed) */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;   // check every hour, so the previous day is cleared soon after midnight

/** retry backoff for failed sync attempts (network / server errors): 5s, 10s, 20s ... capped at 5 minutes */
const RETRY_BASE_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;

/** image cache: downloaded here (worker thread), not in the page - no browser CORS limits on S3 */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 15 * 1000;
const IMAGE_CONCURRENCY = 4;
const IMAGE_REFRESH_DAYS = 7;   // re-download a cached image after this many days (the photo may have changed)
const IMAGE_UNUSED_DAYS = 30;   // delete images no menu has asked for in this many days

/** second copy of the orders (no images) in <userData>/offline-backups, used when the main file is damaged */
const BACKUP_DIR = "offline-backups";
const BACKUP_FILE = "orders-backup.db";
const BACKUP_INTERVAL_MS = 2 * 60 * 1000;   // only written when an order or its sync state changed

let db = null;
let dataDir = null;
let backupTimer = null;
let backupDue = false;
const stmtCache = new Map();
/** prepared statements are compiled once and reused (db.prepare on every call is wasted work) */
const prep = (sql) => { let st = stmtCache.get(sql); if (!st) { if (stmtCache.size > 200) stmtCache.clear(); st = db.prepare(sql); stmtCache.set(sql, st); } return st; };
let cleanupTimer = null;

/* ############################################################################################################ */
/* ################################################## SCHEMA ################################################## */
/* ############################################################################################################ */

const MIGRATIONS = {
  1: `
    CREATE TABLE app_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE cache_categories (
      uuid            TEXT PRIMARY KEY,
      restaurant_uuid TEXT NOT NULL,
      sequence        INTEGER DEFAULT 0,
      data            TEXT NOT NULL            -- full category row from the API (JSON)
    );
    CREATE INDEX idx_cache_categories_restaurant ON cache_categories(restaurant_uuid);

    CREATE TABLE cache_products (
      uuid            TEXT PRIMARY KEY,
      restaurant_uuid TEXT NOT NULL,
      category_uuid   TEXT,
      name            TEXT,
      short_code      TEXT,
      sequence        INTEGER DEFAULT 0,
      data            TEXT NOT NULL            -- full product row from the API (JSON)
    );
    CREATE INDEX idx_cache_products_restaurant ON cache_products(restaurant_uuid, category_uuid);

    CREATE TABLE local_orders (
      uuid                TEXT PRIMARY KEY,    -- generated on the PC, also used as the server uuid
      temp_no             TEXT NOT NULL UNIQUE, -- printed on the bill until the server order_no is known
      order_no            TEXT,                -- server order number, set after sync
      vendor_uuid         TEXT NOT NULL,
      restaurant_uuid     TEXT NOT NULL,
      staff_uuid          TEXT,
      order_type          TEXT NOT NULL,
      customer_uuid       TEXT,
      customer_name       TEXT,
      item_count          INTEGER NOT NULL,
      net_amount_paise    INTEGER NOT NULL,
      tax_amount_paise    INTEGER NOT NULL,
      billing_amount_paise INTEGER NOT NULL,
      sync_state          TEXT NOT NULL DEFAULT 'LOCAL',   -- LOCAL | SYNCING | SYNCED | FAILED
      last_error          TEXT,
      created_dt          TEXT NOT NULL,       -- ISO time the order was taken (sent as x-offline-created-at)
      synced_dt           TEXT
    );
    CREATE INDEX idx_local_orders_state ON local_orders(restaurant_uuid, sync_state);
    CREATE INDEX idx_local_orders_created ON local_orders(created_dt);

    CREATE TABLE local_order_items (
      uuid                  TEXT PRIMARY KEY,
      restaurant_order_uuid TEXT NOT NULL REFERENCES local_orders(uuid) ON DELETE CASCADE,
      product_uuid          TEXT NOT NULL,
      product_name          TEXT NOT NULL,     -- snapshot: the menu may change later
      quantity              REAL NOT NULL,
      product_amount_paise  INTEGER NOT NULL,  -- unit price used
      amount_paise          INTEGER NOT NULL,
      tax_amount_paise      INTEGER NOT NULL,
      total_amount_paise    INTEGER NOT NULL,
      tax_details           TEXT,              -- JSON snapshot of the tax split
      created_dt            TEXT NOT NULL
    );
    CREATE INDEX idx_local_order_items_order ON local_order_items(restaurant_order_uuid);

    CREATE TABLE outbox (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,   -- FIFO order
      entity          TEXT NOT NULL,                       -- 'ORDER'
      op              TEXT NOT NULL,                       -- 'CREATE'
      entity_uuid     TEXT NOT NULL,
      restaurant_uuid TEXT NOT NULL,
      payload         TEXT NOT NULL,                       -- JSON body sent to the API
      status          TEXT NOT NULL DEFAULT 'PENDING',     -- PENDING | SYNCING | DONE | FAILED
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_try_at     TEXT,
      last_error      TEXT,
      created_dt      TEXT NOT NULL,
      done_dt         TEXT
    );
    CREATE INDEX idx_outbox_status ON outbox(status, id);
    CREATE UNIQUE INDEX idx_outbox_entity ON outbox(entity, op, entity_uuid);
  `,
  2: `
    CREATE TABLE cache_images (
      url           TEXT PRIMARY KEY,          -- the exact URL the UI uses as <img src>
      mime          TEXT NOT NULL,             -- e.g. image/jpeg
      data          BLOB NOT NULL,
      size          INTEGER NOT NULL,
      fetched_at    TEXT NOT NULL,             -- when it was downloaded
      last_seen_at  TEXT NOT NULL              -- last time a menu listed it (unused ones are removed)
    );
    CREATE INDEX idx_cache_images_seen ON cache_images(last_seen_at);
  `,
  3: `
    -- TAKEAWAY packing charge (already inside the item's / order's tax and billing amounts, like on the server)
    ALTER TABLE local_order_items ADD COLUMN packing_amount_paise INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE local_orders      ADD COLUMN packing_paise        INTEGER NOT NULL DEFAULT 0;
  `,
};

function migrate(target = db) {
  const current = target.pragma("user_version", { simple: true });
  for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
    target.transaction(() => {
      target.exec(MIGRATIONS[version]);
      target.pragma(`user_version = ${version}`);
    })();
  }
}

/* ############################################################################################################ */
/* ################################################## HELPERS ################################################# */
/* ############################################################################################################ */

const nowIso = () => new Date().toISOString();

/** rupees (number | string) -> integer paise */
const toPaise = (amount) => {
  const value = Number(amount);
  return Number.isFinite(value) ? Math.round(value * 100) : 0;
};

const parseJson = (text, fallback = null) => {
  if (text === null || text === undefined) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};

const requireString = (value, name) => {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} is required`);
  return value;
};

const getMeta = (key) => {
  const row = prep("SELECT value FROM app_meta WHERE key = ?").get(key);
  return row ? row.value : null;
};

const setMeta = (key, value) => {
  prep("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value === null || value === undefined ? null : String(value));
};

/** short id for this PC, created once - makes temporary bill numbers unique across counters */
const terminalId = () => {
  let id = getMeta("terminal_id");
  if (!id) {
    id = crypto.randomBytes(2).toString("hex").toUpperCase();
    setMeta("terminal_id", id);
  }
  return id;
};

/** next temporary bill number, e.g. OFF-3FA2-241014-007 (counter resets daily; numbers already used are skipped, so a
 *  PC clock that was set back, or a restored backup, can never block a sale) */
const nextTempNo = (createdIso) => {
  const d = new Date(createdIso);
  const day = `${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  let counter = getMeta("bill_counter_date") === day ? Number(getMeta("bill_counter") || 0) + 1 : 1;
  const numberOf = (n) => `OFF-${terminalId()}-${day}-${String(n).padStart(3, "0")}`;
  const used = prep("SELECT 1 FROM local_orders WHERE temp_no = ?");
  while (used.get(numberOf(counter))) counter++;
  setMeta("bill_counter_date", day);
  setMeta("bill_counter", counter);
  return numberOf(counter);
};

const orderSummary = (row) => row && ({
  uuid: row.uuid,
  temp_no: row.temp_no,
  order_no: row.order_no,
  restaurant_uuid: row.restaurant_uuid,
  order_type: row.order_type,
  customer_name: row.customer_name,
  staff_uuid: row.staff_uuid,
  customer_uuid: row.customer_uuid,
  item_count: row.item_count,
  net_amount: row.net_amount_paise / 100,
  packing_charges: (row.packing_paise || 0) / 100,
  tax_amount: row.tax_amount_paise / 100,
  billing_amount: row.billing_amount_paise / 100,
  sync_state: row.sync_state,
  last_error: row.last_error,
  created_dt: row.created_dt,
  synced_dt: row.synced_dt,
});

/** recover rows left half-way by a crash - only at startup, never while a sync may be running */
function recoverInterrupted() {
  db.transaction(() => {
    prep("UPDATE outbox SET status = 'PENDING' WHERE status = 'SYNCING'").run();
    prep("UPDATE local_orders SET sync_state = 'LOCAL' WHERE sync_state = 'SYNCING'").run();
  })();
}

/**
 * daily cleanup: remove orders that reached the server before today (they live on the server now) and old images.
 * Only SYNCED orders / DONE outbox rows are removed - LOCAL, SYNCING and FAILED orders stay until they sync.
 * Items go with their order (ON DELETE CASCADE).
 */
function cleanup() {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const cutoff = startOfToday.toISOString();
  db.transaction(() => {
    prep("DELETE FROM outbox WHERE status = 'DONE' AND done_dt < ?").run(cutoff);
    prep(
      "DELETE FROM local_orders WHERE sync_state = 'SYNCED' AND synced_dt < ? " +
      "AND NOT EXISTS (SELECT 1 FROM outbox WHERE outbox.entity_uuid = local_orders.uuid AND outbox.status <> 'DONE')"
    ).run(cutoff);

    const unusedCutoff = new Date(Date.now() - IMAGE_UNUSED_DAYS * 24 * 60 * 60 * 1000).toISOString();
    prep("DELETE FROM cache_images WHERE last_seen_at < ?").run(unusedCutoff);
  })();
}

/** download one image -> { mime, data } | null (not an image, too big, error, timeout) */
async function downloadImage(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
    if (!response.ok) return null;
    const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!mime.startsWith("image/")) return null;
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > IMAGE_MAX_BYTES) return null;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > IMAGE_MAX_BYTES) return null;
    return { mime, data };
  } catch {
    return null;
  }
}

const isHttpUrl = (value) => {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
};

/* ############################################################################################################ */
/* ################################################# OPERATIONS ############################################### */
/* ############################################################################################################ */

/** per-PC settings the UI may read/write (stored in app_meta) */
const SETTING_KEYS = ["kot_printer", "kot_paper_mm", "receipt_printer", "receipt_paper_size", "receipt_paper_profiles", "kot_templates", "invoice_templates"];

/** JSON settings (paper profiles, print templates) - cutting one short would make it unreadable, so too long is refused */
const JSON_SETTING_KEYS = ["receipt_paper_profiles", "kot_templates", "invoice_templates"];
const JSON_SETTING_MAX = 2 * 1024 * 1024;

const requireSettingKey = (key) => {
  if (!SETTING_KEYS.includes(key)) throw new Error(`Unknown setting: ${key}`);
  return key;
};

const OPERATIONS = {
  /** { terminal_id, computer } - computer: this PC's Windows name, as the printer service reports it (os.hostname) */
  "terminal.info": () => ({ terminal_id: terminalId(), computer: os.hostname() }),

  /** -> value | null */
  "settings.get": ({ key }) => getMeta(`setting:${requireSettingKey(key)}`),

  /** value null/'' clears the setting */
  "settings.set": ({ key, value }) => {
    requireSettingKey(key);
    if (value === null || value === undefined || value === "") prep("DELETE FROM app_meta WHERE key = ?").run(`setting:${key}`);
    else if (JSON_SETTING_KEYS.includes(key)) {
      if (String(value).length > JSON_SETTING_MAX) throw new Error(`Setting ${key} is too large`);
      setMeta(`setting:${key}`, String(value));
    }
    else setMeta(`setting:${key}`, String(value).slice(0, 200));
    return true;
  },

  /* ---------------------------------------------- menu cache ---------------------------------------------- */

  /** replace the cached menu of one restaurant -> { pulled_at } */
  "menu.save": ({ restaurant_uuid, categories, products }) => {
    requireString(restaurant_uuid, "restaurant_uuid");
    if (!Array.isArray(categories) || !Array.isArray(products)) throw new Error("categories and products must be arrays");

    const pulledAt = nowIso();
    const insertCategory = prep("INSERT OR REPLACE INTO cache_categories (uuid, restaurant_uuid, sequence, data) VALUES (?, ?, ?, ?)");
    const insertProduct = prep("INSERT OR REPLACE INTO cache_products (uuid, restaurant_uuid, category_uuid, name, short_code, sequence, data) VALUES (?, ?, ?, ?, ?, ?, ?)");

    db.transaction(() => {
      prep("DELETE FROM cache_categories WHERE restaurant_uuid = ?").run(restaurant_uuid);
      prep("DELETE FROM cache_products WHERE restaurant_uuid = ?").run(restaurant_uuid);
      for (const c of categories) {
        if (!c || !c.uuid) continue;
        insertCategory.run(c.uuid, restaurant_uuid, Number(c.sequence) || 0, JSON.stringify(c));
      }
      for (const p of products) {
        if (!p || !p.uuid) continue;
        insertProduct.run(p.uuid, restaurant_uuid, p.category_uuid || null, p.name || null, p.short_code || null, Number(p.sequence) || 0, JSON.stringify(p));
      }
      setMeta(`menu_pulled_at:${restaurant_uuid}`, pulledAt);
    })();

    return { pulled_at: pulledAt };
  },

  /** -> { categories, products, pulled_at } (pulled_at null when nothing is cached) */
  "menu.get": ({ restaurant_uuid }) => {
    requireString(restaurant_uuid, "restaurant_uuid");
    const categories = prep("SELECT data FROM cache_categories WHERE restaurant_uuid = ? ORDER BY sequence, rowid").all(restaurant_uuid);
    const products = prep("SELECT data FROM cache_products WHERE restaurant_uuid = ? ORDER BY sequence, rowid").all(restaurant_uuid);
    return {
      categories: categories.map((r) => parseJson(r.data)).filter(Boolean),
      products: products.map((r) => parseJson(r.data)).filter(Boolean),
      pulled_at: getMeta(`menu_pulled_at:${restaurant_uuid}`),
    };
  },

  /** reflect an offline sale in the cached stock of stock-tracked products */
  "menu.deductStock": ({ restaurant_uuid, items }) => {
    requireString(restaurant_uuid, "restaurant_uuid");
    const select = prep("SELECT data FROM cache_products WHERE uuid = ? AND restaurant_uuid = ?");
    const update = prep("UPDATE cache_products SET data = ? WHERE uuid = ?");
    db.transaction(() => {
      for (const item of items || []) {
        const row = select.get(item.product_uuid, restaurant_uuid);
        const product = row && parseJson(row.data);
        if (!product || Number(product.track_stock) !== 1) continue;
        product.stock_quantity = Number(product.stock_quantity || 0) - Number(item.quantity || 0);
        update.run(JSON.stringify(product), item.product_uuid);
      }
    })();
    return true;
  },

  /* ---------------------------------------------- image cache --------------------------------------------- */

  /**
   * Make sure these image URLs are stored locally: marks them as still used, downloads the ones that are missing or
   * older than IMAGE_REFRESH_DAYS (a few at a time). Runs in the background while online.
   * -> { requested, downloaded, failed, cached }
   */
  "images.cache": async ({ urls }) => {
    const list = [...new Set((Array.isArray(urls) ? urls : []).filter(isHttpUrl))].slice(0, 5000);
    const now = nowIso();
    const touch = prep("UPDATE cache_images SET last_seen_at = ? WHERE url = ?");
    db.transaction(() => { for (const url of list) touch.run(now, url); })();

    const refreshBefore = new Date(Date.now() - IMAGE_REFRESH_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const fresh = prep("SELECT 1 FROM cache_images WHERE url = ? AND fetched_at >= ?");
    const todo = list.filter((url) => !fresh.get(url, refreshBefore));

    const save = prep(`
      INSERT INTO cache_images (url, mime, data, size, fetched_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET mime = excluded.mime, data = excluded.data, size = excluded.size,
        fetched_at = excluded.fetched_at, last_seen_at = excluded.last_seen_at
    `);
    let downloaded = 0;
    let failed = 0;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const url = todo[next++];
        const image = await downloadImage(url);
        if (!db) return;                               // app closing
        if (image) { save.run(url, image.mime, image.data, image.data.length, nowIso(), nowIso()); downloaded++; }
        else failed++;                                 // keep any older copy we already have
      }
    };
    await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, todo.length) }, worker));

    const cached = prep("SELECT COUNT(*) AS n FROM cache_images").get().n;
    return { requested: list.length, downloaded, failed, cached };
  },

  /** one stored image -> { mime, data (bytes) } | null */
  "images.get": ({ url }) => {
    if (!isHttpUrl(url)) return null;
    const row = prep("SELECT mime, data FROM cache_images WHERE url = ?").get(url);
    return row ? { mime: row.mime, data: row.data } : null;
  },

  /* ------------------------------------------------ orders ------------------------------------------------ */

  /**
   * Save an order taken offline together with its outbox row, in one transaction.
   * args: { order, items, created_dt } - order/items are the exact API payloads (rupee amounts, uuids set by the caller)
   * -> { uuid, temp_no, terminal_id }
   */
  "orders.create": ({ order, items, created_dt }) => {
    if (!order || typeof order !== "object") throw new Error("order is required");
    if (!Array.isArray(items) || items.length === 0) throw new Error("items are required");
    requireString(order.uuid, "order.uuid");
    requireString(order.restaurant_uuid, "order.restaurant_uuid");
    requireString(order.vendor_uuid, "order.vendor_uuid");
    requireString(order.order_type, "order.order_type");
    const createdDt = created_dt && !isNaN(new Date(created_dt).getTime()) ? new Date(created_dt).toISOString() : nowIso();

    return db.transaction(() => {
      const tempNo = nextTempNo(createdDt);
      const terminal = terminalId();
      const payloadOrder = {
        ...order,
        metadata: { ...(order.metadata || {}), offline: { ...((order.metadata || {}).offline || {}), temp_no: tempNo, terminal_id: terminal } },
      };

      prep(`
        INSERT INTO local_orders (uuid, temp_no, vendor_uuid, restaurant_uuid, staff_uuid, order_type, customer_uuid, customer_name,
          item_count, net_amount_paise, tax_amount_paise, billing_amount_paise, packing_paise, sync_state, created_dt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LOCAL', ?)
      `).run(
        order.uuid, tempNo, order.vendor_uuid, order.restaurant_uuid, order.staff_uuid || null, order.order_type,
        order.customer_uuid || null, (payloadOrder.metadata.offline.customer_name || null),
        items.length, toPaise(order.net_amount), toPaise(order.tax_amount), toPaise(order.billing_amount),
        items.reduce((sum, item) => sum + toPaise(item.packing_amount || 0), 0), createdDt,
      );

      const insertItem = prep(`
        INSERT INTO local_order_items (uuid, restaurant_order_uuid, product_uuid, product_name, quantity, product_amount_paise,
          amount_paise, tax_amount_paise, total_amount_paise, tax_details, packing_amount_paise, created_dt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of items) {
        requireString(item.uuid, "item.uuid");
        requireString(item.product_uuid, "item.product_uuid");
        insertItem.run(
          item.uuid, order.uuid, item.product_uuid, item.product_name || "", Number(item.quantity) || 0,
          toPaise(item.product_amount), toPaise(item.amount), toPaise(item.tax_amount), toPaise(item.total_amount),
          item.tax_details ? JSON.stringify(item.tax_details) : null, toPaise(item.packing_amount || 0), createdDt,
        );
      }

      prep(`
        INSERT INTO outbox (entity, op, entity_uuid, restaurant_uuid, payload, status, created_dt)
        VALUES ('ORDER', 'CREATE', ?, ?, ?, 'PENDING', ?)
      `).run(order.uuid, order.restaurant_uuid, JSON.stringify({ order: payloadOrder, items, created_dt: createdDt }), nowIso());

      return { uuid: order.uuid, temp_no: tempNo, terminal_id: terminal };
    })();
  },

  /**
   * offline orders of a restaurant, newest first -> [summary]
   * args: { restaurant_uuid, sync_state?, states?: [], from?: ISO, to?: ISO, limit? }
   */
  "orders.list": ({ restaurant_uuid, sync_state, states, from, to, limit }) => {
    requireString(restaurant_uuid, "restaurant_uuid");
    const max = Math.min(Math.max(Number(limit) || 50, 1), 1000);
    const where = ["restaurant_uuid = ?"];
    const params = [restaurant_uuid];
    const wanted = sync_state ? [sync_state] : Array.isArray(states) ? states.filter((v) => typeof v === "string") : [];
    if (wanted.length) { where.push(`sync_state IN (${wanted.map(() => "?").join(", ")})`); params.push(...wanted); }
    if (from) { where.push("created_dt >= ?"); params.push(new Date(from).toISOString()); }
    if (to) { where.push("created_dt <= ?"); params.push(new Date(to).toISOString()); }
    const rows = prep(`SELECT * FROM local_orders WHERE ${where.join(" AND ")} ORDER BY created_dt DESC LIMIT ?`).all(...params, max);
    return rows.map(orderSummary);
  },

  /** one offline order with its items and the payload sent to the server -> { order, items, payload } | null */
  "orders.get": ({ uuid }) => {
    requireString(uuid, "uuid");
    const row = prep("SELECT * FROM local_orders WHERE uuid = ?").get(uuid);
    if (!row) return null;
    const items = prep("SELECT * FROM local_order_items WHERE restaurant_order_uuid = ? ORDER BY rowid").all(uuid);
    const outbox = prep("SELECT payload FROM outbox WHERE entity = 'ORDER' AND entity_uuid = ?").get(uuid);
    return {
      order: orderSummary(row),
      items: items.map((i) => ({
        uuid: i.uuid,
        product_uuid: i.product_uuid,
        product_name: i.product_name,
        quantity: i.quantity,
        product_amount: i.product_amount_paise / 100,
        amount: i.amount_paise / 100,
        packing_amount: (i.packing_amount_paise || 0) / 100,
        tax_amount: i.tax_amount_paise / 100,
        total_amount: i.total_amount_paise / 100,
        tax_details: parseJson(i.tax_details),
      })),
      payload: outbox ? parseJson(outbox.payload) : null,
    };
  },

  /* ------------------------------------------------ outbox ------------------------------------------------ */

  /** take the oldest row that is due and mark it SYNCING -> { id, entity, op, entity_uuid, payload, attempts } | null */
  "outbox.claimNext": ({ restaurant_uuid } = {}) => {
    return db.transaction(() => {
      const now = nowIso();
      const row = restaurant_uuid
        ? prep("SELECT * FROM outbox WHERE status = 'PENDING' AND restaurant_uuid = ? AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY id LIMIT 1").get(restaurant_uuid, now)
        : prep("SELECT * FROM outbox WHERE status = 'PENDING' AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY id LIMIT 1").get(now);
      if (!row) return null;
      prep("UPDATE outbox SET status = 'SYNCING' WHERE id = ?").run(row.id);
      prep("UPDATE local_orders SET sync_state = 'SYNCING' WHERE uuid = ?").run(row.entity_uuid);
      return { id: row.id, entity: row.entity, op: row.op, entity_uuid: row.entity_uuid, payload: parseJson(row.payload), attempts: row.attempts };
    })();
  },

  /** the server accepted the row */
  "outbox.done": ({ id, order_no }) => {
    const row = prep("SELECT entity_uuid FROM outbox WHERE id = ?").get(id);
    if (!row) return false;
    const now = nowIso();
    db.transaction(() => {
      prep("UPDATE outbox SET status = 'DONE', done_dt = ?, last_error = NULL WHERE id = ?").run(now, id);
      prep("UPDATE local_orders SET sync_state = 'SYNCED', synced_dt = ?, order_no = COALESCE(?, order_no), last_error = NULL WHERE uuid = ?")
        .run(now, order_no || null, row.entity_uuid);
    })();
    return true;
  },

  /** temporary problem (no network, server error) - try again later with backoff -> { next_try_at } */
  "outbox.retry": ({ id, error }) => {
    const row = prep("SELECT entity_uuid, attempts FROM outbox WHERE id = ?").get(id);
    if (!row) return null;
    const attempts = row.attempts + 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
    const nextTry = new Date(Date.now() + delay).toISOString();
    db.transaction(() => {
      prep("UPDATE outbox SET status = 'PENDING', attempts = ?, next_try_at = ?, last_error = ? WHERE id = ?").run(attempts, nextTry, String(error || ""), id);
      prep("UPDATE local_orders SET sync_state = 'LOCAL', last_error = ? WHERE uuid = ?").run(String(error || ""), row.entity_uuid);
    })();
    return { next_try_at: nextTry };
  },

  /** the server refused the data (4xx) - stop retrying, staff must look at it */
  "outbox.fail": ({ id, error }) => {
    const row = prep("SELECT entity_uuid, attempts FROM outbox WHERE id = ?").get(id);
    if (!row) return false;
    db.transaction(() => {
      prep("UPDATE outbox SET status = 'FAILED', attempts = ?, last_error = ? WHERE id = ?").run(row.attempts + 1, String(error || ""), id);
      prep("UPDATE local_orders SET sync_state = 'FAILED', last_error = ? WHERE uuid = ?").run(String(error || ""), row.entity_uuid);
    })();
    return true;
  },

  /** put FAILED rows back in the queue (one by entity_uuid, or all of a restaurant) -> number requeued */
  "outbox.requeue": ({ entity_uuid, restaurant_uuid } = {}) => {
    return db.transaction(() => {
      const rows = entity_uuid
        ? prep("SELECT id, entity_uuid FROM outbox WHERE status = 'FAILED' AND entity_uuid = ?").all(entity_uuid)
        : restaurant_uuid
          ? prep("SELECT id, entity_uuid FROM outbox WHERE status = 'FAILED' AND restaurant_uuid = ?").all(restaurant_uuid)
          : prep("SELECT id, entity_uuid FROM outbox WHERE status = 'FAILED'").all();
      for (const r of rows) {
        prep("UPDATE outbox SET status = 'PENDING', next_try_at = NULL WHERE id = ?").run(r.id);
        prep("UPDATE local_orders SET sync_state = 'LOCAL' WHERE uuid = ?").run(r.entity_uuid);
      }
      return rows.length;
    })();
  },

  /** make every PENDING row due now (e.g. the connection just came back) */
  "outbox.wake": () => {
    prep("UPDATE outbox SET next_try_at = NULL WHERE status = 'PENDING'").run();
    return true;
  },

  /** -> { pending, syncing, failed, synced_today } */
  "outbox.stats": ({ restaurant_uuid } = {}) => {
    const where = restaurant_uuid ? "AND restaurant_uuid = ?" : "";
    const args = restaurant_uuid ? [restaurant_uuid] : [];
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    // one pass over the outbox instead of five COUNT queries (called after every claim)
    const row = prep(
      "SELECT COALESCE(SUM(status = 'PENDING'), 0) AS pending, COALESCE(SUM(status = 'SYNCING'), 0) AS syncing, " +
      "COALESCE(SUM(status = 'FAILED'), 0) AS failed, COALESCE(SUM(status = 'DONE' AND done_dt >= ?), 0) AS synced_today " +
      "FROM outbox WHERE 1 = 1 " + where,
    ).get(startOfDay.toISOString(), ...args);
    return { pending: row.pending, syncing: row.syncing, failed: row.failed, synced_today: row.synced_today };
  },
};

/* ############################################################################################################ */
/* ################################################## PUBLIC ################################################## */
/* ############################################################################################################ */

const isCorruption = (error) => /^SQLITE_(CORRUPT|NOTADB)/.test(String(error && error.code)) || (error && error.code === "FYNDYNE_CORRUPT");

/** open the main file and bring it to the current schema; throws when it is damaged */
function openMain(file) {
  // a leftover WAL file means the app did not close normally (power cut, crash) - only then is the full check worth its time
  let unclean = false;
  try { unclean = fs.statSync(`${file}-wal`).size > 0; } catch { /* closed normally, or a new install */ }
  db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");       // an order whose bill was printed must survive a power cut
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("cache_size = -20000");      // ~20 MB page cache
  db.pragma("temp_store = MEMORY");
  if (unclean) {
    const result = db.pragma("quick_check(1)", { simple: true });
    if (result !== "ok") throw Object.assign(new Error(`Offline database is damaged: ${result}`), { code: "FYNDYNE_CORRUPT" });
  }
  migrate();
  recoverInterrupted();
  cleanup();
}

const closeMain = () => {
  stmtCache.clear();
  if (db) { try { db.close(); } catch { /* damaged file */ } }
  db = null;
};

/** tables of the backup; images are left out (large, and downloaded again) */
const BACKUP_TABLES = ["app_meta", "cache_categories", "cache_products", "local_orders", "local_order_items", "outbox"];

/** write the backup next to the old one, then swap it in, so there is always one complete backup */
function writeBackup() {
  const dir = path.join(dataDir, BACKUP_DIR);
  const target = path.join(dir, BACKUP_FILE);
  const temp = `${target}.new`;
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(temp, { force: true });
  const copy = new Database(temp);
  try { migrate(copy); } finally { copy.close(); }
  db.prepare("ATTACH DATABASE ? AS backup").run(temp);
  try {
    db.transaction(() => { for (const table of BACKUP_TABLES) db.exec(`INSERT INTO backup.${table} SELECT * FROM main.${table}`); })();
  } finally {
    db.exec("DETACH DATABASE backup");
  }
  fs.renameSync(temp, target);
  backupDue = false;
}

function backupIfDue() {
  if (!db || !backupDue) return;
  try { writeBackup(); } catch (err) { console.error("[offline-store] backup failed", err); }
}

/** copy every order that can still be read out of the damaged file (newer than the backup) -> number copied */
function salvageOrders(damagedFile) {
  let source;
  let copied = 0;
  try {
    source = new Database(damagedFile, { readonly: true });
    const insert = (table, row, skip = []) => {
      const columns = Object.keys(row).filter((c) => !skip.includes(c));
      return db.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => row[c])).changes;
    };
    const orders = [];
    // row by row: reading stops at the damaged page, everything before it is kept
    try { for (const row of source.prepare("SELECT * FROM outbox").iterate()) orders.push(row); } catch { /* damaged page */ }
    for (const job of orders) {
      try {
        db.transaction(() => {
          const order = source.prepare("SELECT * FROM local_orders WHERE uuid = ?").get(job.entity_uuid);
          if (!order) return;
          const isNew = insert("local_orders", order);
          for (const item of source.prepare("SELECT * FROM local_order_items WHERE restaurant_order_uuid = ?").all(job.entity_uuid)) insert("local_order_items", item);
          insert("outbox", job, ["id"]);
          copied += isNew;
        })();
      } catch { /* this order is in a damaged page */ }
    }
  } catch { /* the file can not be opened at all */ } finally {
    if (source) try { source.close(); } catch { /* ignore */ }
  }
  return copied;
}

/** the main file is damaged: keep it aside for support, start from the backup, then add what is still readable */
function recoverDamaged(file) {
  closeMain();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const damagedFile = path.join(path.dirname(file), `fyndyne-offline.damaged-${stamp}.db`);
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, damagedFile + suffix);
  }
  const backup = path.join(dataDir, BACKUP_DIR, BACKUP_FILE);
  let fromBackup = false;
  if (fs.existsSync(backup)) {
    try {
      fs.copyFileSync(backup, file);
      openMain(file);
      fromBackup = true;
    } catch (err) {
      console.error("[offline-store] the backup could not be used", err);
      closeMain();
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    }
  }
  if (!db) openMain(file);
  const salvaged = salvageOrders(damagedFile);
  recoverInterrupted();
  return { damaged_file: damagedFile, from_backup: fromBackup, salvaged };
}

/**
 * open (or create) the database in the app's userData folder
 * -> null, or { damaged_file, from_backup, salvaged } when the file was damaged and had to be rebuilt
 */
function open(userDataDir) {
  if (db) return null;
  dataDir = userDataDir;
  const file = path.join(userDataDir, DB_FILE);
  let recovery = null;
  try {
    openMain(file);
  } catch (error) {
    if (!isCorruption(error)) { closeMain(); throw error; }   // locked, no permission, disk full: the file itself is fine
    console.error("[offline-store] damaged database", error);
    recovery = recoverDamaged(file);
  }
  backupDue = true;
  cleanupTimer = setInterval(() => {
    try { cleanup(); } catch (err) { console.error("[offline-store] cleanup failed", err); }
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();
  backupTimer = setInterval(backupIfDue, BACKUP_INTERVAL_MS);
  backupTimer.unref();
  return recovery;
}

function close() {
  if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
  if (backupTimer) { clearInterval(backupTimer); backupTimer = null; }
  if (!db) return;
  backupIfDue();
  closeMain();
}

/** operations that change an order or its sync state (the backup must follow) */
const BACKED_UP = new Set(["orders.create", "outbox.done", "outbox.fail", "outbox.requeue", "settings.set", "menu.save"]);

/** run one named operation - the only entry point used by the renderer (via IPC) */
function call(name, args) {
  if (!db) throw new Error("Offline store is not open");
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(OPERATIONS, name)) {
    throw new Error(`Unknown offline store operation: ${name}`);
  }
  const result = OPERATIONS[name](args || {});
  if (BACKED_UP.has(name)) backupDue = true;
  return result;
}

module.exports = { open, close, call };
