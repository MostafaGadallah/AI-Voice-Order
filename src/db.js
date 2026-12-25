'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { ITEMS } = require('./menu');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db');
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  available INTEGER NOT NULL DEFAULT 1,
  options TEXT NOT NULL DEFAULT '[]',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  offtopic INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  history TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT '{}',
  order_id TEXT
);
CREATE TABLE IF NOT EXISTS cart_items (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES menu_items(id),
  qty INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (session_id, item_id)
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  items TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  summary TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  address TEXT,
  email TEXT
);
CREATE TABLE IF NOT EXISTS api_usage (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ip_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  kind TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ip_cooldowns (
  ip TEXT PRIMARY KEY,
  until_ts INTEGER NOT NULL,
  scope TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ip_events ON ip_events (ip, kind, ts);
CREATE INDEX IF NOT EXISTS idx_ip_events_kind_ts ON ip_events (kind, ts);
`);

// Lightweight migrations so an older data/app.db keeps working.
function ensureColumn(table, column, ddl) {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all();
  if (!cols.some((c) => c.name === column)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
}
ensureColumn('sessions', 'offtopic', 'offtopic INTEGER NOT NULL DEFAULT 0');
ensureColumn('ip_cooldowns', 'count', 'count INTEGER NOT NULL DEFAULT 0');
for (const col of ['name', 'phone', 'address', 'email']) {
  ensureColumn('orders', col, col + ' TEXT');
}

(function seed() {
  const { c } = db.prepare('SELECT COUNT(*) AS c FROM menu_items').get();
  if (c > 0) return;
  const ins = db.prepare(
    'INSERT INTO menu_items (id, name, price_cents, available, options, sort) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const tx = db.transaction((items) => {
    items.forEach((it, i) =>
      ins.run(it.id, it.name, it.price_cents, it.available ? 1 : 0, JSON.stringify(it.options || []), i)
    );
  });
  tx(ITEMS);
})();

const stmt = {
  menu: db.prepare('SELECT id, name, price_cents, available, options FROM menu_items ORDER BY sort'),
  item: db.prepare('SELECT id, name, price_cents, available, options FROM menu_items WHERE id = ?'),
  createSession: db.prepare('INSERT INTO sessions (id, ip, created_at, last_seen) VALUES (?, ?, ?, ?)'),
  session: db.prepare('SELECT * FROM sessions WHERE id = ?'),
  touch: db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?'),
  addTurn: db.prepare('UPDATE sessions SET turns = turns + 1, last_seen = ? WHERE id = ?'),
  bumpOffTopic: db.prepare('UPDATE sessions SET offtopic = offtopic + 1, last_seen = ? WHERE id = ?'),
  finish: db.prepare('UPDATE sessions SET finished = 1 WHERE id = ?'),
  history: db.prepare('UPDATE sessions SET history = ? WHERE id = ?'),
  state: db.prepare('UPDATE sessions SET state = ? WHERE id = ?'),
  setOrder: db.prepare('UPDATE sessions SET order_id = ? WHERE id = ?'),
  cartRows: db.prepare(`
    SELECT c.item_id AS id, m.name, m.price_cents, c.qty, c.note
    FROM cart_items c JOIN menu_items m ON m.id = c.item_id
    WHERE c.session_id = ? ORDER BY m.sort`),
  upsertCart: db.prepare(`
    INSERT INTO cart_items (session_id, item_id, qty, note) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id, item_id) DO UPDATE SET qty = excluded.qty,
      note = COALESCE(excluded.note, cart_items.note)`),
  setNote: db.prepare('UPDATE cart_items SET note = ? WHERE session_id = ? AND item_id = ?'),
  clearCart: db.prepare('DELETE FROM cart_items WHERE session_id = ?'),
  nextSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM orders'),
  insertOrder: db.prepare(`
    INSERT INTO orders (id, seq, session_id, created_at, items, total_cents, summary, name, phone, address, email)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  order: db.prepare('SELECT * FROM orders WHERE id = ?'),
};

const egp = (cents) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));

function getMenu() {
  return stmt.menu.all().map((r) => ({
    id: r.id,
    name: r.name,
    price: r.price_cents / 100,
    price_cents: r.price_cents,
    available: !!r.available,
    options: JSON.parse(r.options || '[]'),
  }));
}

function getCart(sessionId) {
  const rows = stmt.cartRows.all(sessionId);
  const items = rows.map((r) => ({
    id: r.id,
    name: r.name,
    qty: r.qty,
    note: r.note || null,
    price: r.price_cents / 100,
    line_total: (r.price_cents * r.qty) / 100,
  }));
  const total_cents = rows.reduce((sum, r) => sum + r.price_cents * r.qty, 0);
  return { items, total: total_cents / 100, total_cents, count: items.reduce((n, i) => n + i.qty, 0) };
}

function addToCart(sessionId, itemId, qty, note) {
  stmt.upsertCart.run(sessionId, itemId, qty, note || null);
}

function setNote(sessionId, itemId, note) {
  stmt.setNote.run(note, sessionId, itemId);
}

function createOrder(sessionId, customer) {
  const cart = getCart(sessionId);
  if (!cart.items.length) return null;
  const seq = stmt.nextSeq.get().seq;
  const id = 'ord_' + seq + '_' + Date.now().toString(36);
  const itemLines = cart.items.map((it) => {
    const note = it.note ? ' (' + it.note + ')' : '';
    return '- ' + it.name + note + ' × ' + it.qty + ' = ' + egp(it.line_total * 100) + ' جنيه';
  });
  const summary = [
    'طلب رقم ' + seq,
    'الاسم: ' + customer.name,
    'الموبايل: ' + customer.phone,
    'العنوان: ' + customer.address,
    customer.email ? 'الإيميل: ' + customer.email : null,
    ...itemLines,
    'الإجمالي: ' + egp(cart.total_cents) + ' جنيه',
    'ده ديمو: الطلب اتسجل على السيرفر وبيتعرض على الشاشة بس، مفيش أي رسالة بتتبعت لأي حد.',
  ]
    .filter(Boolean)
    .join('\n');

  stmt.insertOrder.run(
    id,
    seq,
    sessionId,
    Date.now(),
    JSON.stringify(cart.items),
    cart.total_cents,
    summary,
    customer.name,
    customer.phone,
    customer.address,
    customer.email || null
  );
  stmt.setOrder.run(id, sessionId);
  return { id, seq, items: cart.items, total: cart.total, total_cents: cart.total_cents, summary, customer };
}

module.exports = {
  db,
  egp,
  getMenu,
  getItem: (id) => {
    const r = stmt.item.get(id);
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      price: r.price_cents / 100,
      price_cents: r.price_cents,
      available: !!r.available,
      options: JSON.parse(r.options || '[]'),
    };
  },
  createSession: (id, ip) => stmt.createSession.run(id, ip, Date.now(), Date.now()),
  getSession: (id) => stmt.session.get(id),
  touchSession: (id) => stmt.touch.run(Date.now(), id),
  addTurn: (id) => stmt.addTurn.run(Date.now(), id),
  bumpOffTopic: (id) => stmt.bumpOffTopic.run(Date.now(), id),
  finishSession: (id) => stmt.finish.run(id),
  setHistory: (id, history) => stmt.history.run(JSON.stringify(history), id),
  setState: (id, state) => stmt.state.run(JSON.stringify(state), id),
  getCart,
  addToCart,
  setNote,
  clearCart: (id) => stmt.clearCart.run(id),
  createOrder,
  getOrder: (id) => stmt.order.get(id),
};
