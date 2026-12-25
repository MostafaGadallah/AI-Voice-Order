// End-to-end walkthrough in MOCK=1: no API calls, no key needed.
//   node test/walkthrough.mjs     (or: npm run test:mock)
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIO = readFileSync(path.join(ROOT, 'test', 'sample.webm'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : ''));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(extraEnv) {
  const port = 4100 + Math.floor(Math.random() * 800);
  const dir = mkdtempSync(path.join(tmpdir(), 'vmenu-'));
  const dbPath = path.join(dir, 'app.db');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, MOCK: '1', PORT: String(port), DB_PATH: dbPath, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return { base, child, dbPath, log: () => log };
    } catch {}
    await sleep(250);
  }
  child.kill();
  throw new Error('server did not start:\n' + log);
}

const json = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });

const voiceTurn = (base, sid) =>
  fetch(base + '/api/turn/voice', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'X-Session-Id': sid },
    body: AUDIO,
  }).then(json);

const textTurn = (base, sid, text) =>
  fetch(base + '/api/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sid, text }),
  }).then(json);

const confirm = (base, sid, customer) =>
  fetch(base + '/api/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sid, customer }),
  }).then(json);

const newSession = (base) => fetch(base + '/api/session', { method: 'POST' }).then(json);

const CUSTOMER = {
  name: 'مصطفى محمود',
  phone: '+20 102 435 5185',
  address: 'الجيزة، الهرم، شارع فيصل، عمارة 12',
};

const OFF_TOPIC = 'ايه اكبر بحر في العالم؟';

/* ================================================================== */
console.log('\n[1] menu, session, the full order flow (MOCK=1)');
const s1 = await startServer({});

try {
  const menu = await fetch(s1.base + '/api/menu').then(json);
  check('menu has 8 items', menu.body.items.length === 8, menu.body.items.length);
  const koshary = menu.body.items.find((i) => i.id === 'koshary');
  const mango = menu.body.items.find((i) => i.id === 'mango');
  check('koshary costs 45 EGP and is available', koshary.price === 45 && koshary.available === true, koshary);
  check('mango is marked unavailable', mango.available === false, mango);
  check('two items are sold out', menu.body.items.filter((i) => !i.available).length === 2);

  const sess = await newSession(s1.base);
  check('session created with 8 turns left', sess.body.ok === true && sess.body.turns_left === 8, sess.body);
  check('server reports mock mode', sess.body.mode === 'mock', sess.body.mode);
  const sid = sess.body.session_id;

  const t1 = await voiceTurn(s1.base, sid);
  check('turn 1 accepted (200)', t1.status === 200, t1);
  check('turn 1 transcript came back', typeof t1.body.transcript === 'string' && t1.body.transcript.includes('كشري'), t1.body.transcript);
  check('turn 1 asks the spice follow-up', /سبايسي/.test(t1.body.reply), t1.body.reply);
  check('turn 1 cart: 1x koshary, total 45', t1.body.cart.items.length === 1 && t1.body.cart.total === 45, t1.body.cart);
  check('turn 1 turns_left is 7', t1.body.turns_left === 7, t1.body.turns_left);

  const t2 = await voiceTurn(s1.base, sid);
  check('turn 2 applies the spice note', t2.body.cart.items[0].note === 'سبايسي', t2.body.cart.items[0]);
  check('turn 2 total still 45', t2.body.cart.total === 45, t2.body.cart.total);

  const t3 = await voiceTurn(s1.base, sid);
  check('turn 3 cart has 2 items, total 65', t3.body.cart.items.length === 2 && t3.body.cart.total === 65, t3.body.cart);

  const t4 = await voiceTurn(s1.base, sid);
  check('turn 4 refuses the sold-out item', /نفذت/.test(t4.body.reply), t4.body.reply);
  check('turn 4 cart unchanged (2 items, 65)', t4.body.cart.items.length === 2 && t4.body.cart.total === 65, t4.body.cart);
  check('turn 4 cart has no mango row', !t4.body.cart.items.some((i) => i.id === 'mango'));

  const t5 = await voiceTurn(s1.base, sid);
  check('turn 5 cart: 3 items, total 135', t5.body.cart.items.length === 3 && t5.body.cart.total === 135, t5.body.cart);
  check('turn 5 reply carries the server total', /135/.test(t5.body.reply), t5.body.reply);

  const t6 = await voiceTurn(s1.base, sid);
  check('turn 6 points at the confirm button', /تأكيد الطلب/.test(t6.body.reply), t6.body.reply);

  const t7 = await voiceTurn(s1.base, sid);
  const t8 = await voiceTurn(s1.base, sid);
  check('turn 7 and 8 still work', t7.status === 200 && t8.status === 200, [t7.status, t8.status]);
  check('turn 8 says the demo turn is over', /آخر رد/.test(t8.body.reply) || t8.body.session_finished === true, t8.body.reply);
  check('turn 8 leaves 0 turns', t8.body.turns_left === 0, t8.body.turns_left);

  const t9 = await voiceTurn(s1.base, sid);
  check('turn 9 is refused with 429 session_finished', t9.status === 429 && t9.body.blocked === 'session', { status: t9.status, blocked: t9.body.blocked });

  /* ---- checkout details ---- */
  console.log('\n[1b] checkout collects name, Egyptian phone, address (email optional)');
  const noCustomer = await confirm(s1.base, sid, undefined);
  check('confirm without details is rejected (400)', noCustomer.status === 400 && noCustomer.body.error === 'invalid_customer', noCustomer.body);
  check('missing name, phone and address are all reported', !!(noCustomer.body.errors && noCustomer.body.errors.name && noCustomer.body.errors.phone && noCustomer.body.errors.address), noCustomer.body.errors);

  const badPhone = await confirm(s1.base, sid, { ...CUSTOMER, phone: '123456' });
  check('non-Egyptian phone is rejected', badPhone.status === 400 && !!badPhone.body.errors.phone, badPhone.body.errors);

  const emptyAddress = await confirm(s1.base, sid, { ...CUSTOMER, address: '   ' });
  check('empty address is rejected', emptyAddress.status === 400 && !!emptyAddress.body.errors.address, emptyAddress.body.errors);

  const badEmail = await confirm(s1.base, sid, { ...CUSTOMER, email: 'not-an-email' });
  check('malformed optional email is rejected', badEmail.status === 400 && !!badEmail.body.errors.email, badEmail.body.errors);

  const order = await confirm(s1.base, sid, CUSTOMER);
  check('confirm creates order #1 with total 135', order.body.ok && order.body.order.seq === 1 && order.body.order.total === 135, order.body.order);
  check('phone is stored normalized (01024355185)', order.body.order.customer.phone === '01024355185', order.body.order.customer);
  check('summary shows name, phone and address', /مصطفى/.test(order.body.order.summary) && /01024355185/.test(order.body.order.summary) && /الهرم/.test(order.body.order.summary), order.body.order.summary);
  check('summary keeps the koshary note and the total', /سبايسي/.test(order.body.order.summary) && /135/.test(order.body.order.summary), order.body.order.summary);
  check('summary states nothing is sent anywhere', /مفيش أي رسالة/.test(order.body.order.summary), order.body.order.summary);

  const again = await confirm(s1.base, sid, CUSTOMER);
  check('confirm is idempotent (same order id)', again.body.already === true && again.body.order.id === order.body.order.id);

  /* ================================================================ */
  console.log('\n[2] per-IP limits: 10 voice requests/hour, 3 sessions/day');
  const s2 = await newSession(s1.base);
  check('second session allowed', s2.body.ok === true, s2.body);
  const sid2 = s2.body.session_id;

  const emptyConfirm = await confirm(s1.base, sid2, CUSTOMER);
  check('confirm on an empty cart is refused (400 empty_cart)', emptyConfirm.status === 400 && emptyConfirm.body.error === 'empty_cart', emptyConfirm.body);

  const v1 = await voiceTurn(s1.base, sid2);
  const v2 = await voiceTurn(s1.base, sid2);
  check('voice requests 9 and 10 are accepted', v1.status === 200 && v2.status === 200, [v1.status, v2.status]);
  check('voice_remaining hits 0', v2.body.limits.voice_remaining === 0, v2.body.limits);

  const v3 = await voiceTurn(s1.base, sid2);
  check('voice request 11 is refused with 429 voice', v3.status === 429 && v3.body.blocked === 'voice', { status: v3.status, blocked: v3.body.blocked });
  check('voice refusal message names the wait', /دقيقة/.test(v3.body.reply), v3.body.reply);

  const typed = await textTurn(s1.base, sid2, 'عايز طعمية');
  check('typed request still works while voice is capped', typed.status === 200, { status: typed.status, blocked: typed.body.blocked });

  const s3 = await newSession(s1.base);
  check('third session allowed', s3.body.ok === true, s3.body);
  const s4 = await newSession(s1.base);
  check('fourth session refused with 429 sessions', s4.status === 429 && s4.body.blocked === 'sessions', { status: s4.status, blocked: s4.body.blocked });

  /* ================================================================ */
  console.log('\n[3] scope guard: off-topic refusal, 3 strikes close the session');
  const o1 = await textTurn(s1.base, sid2, OFF_TOPIC);
  check('off-topic turn is refused, not answered', o1.status === 200 && o1.body.off_topic === true, o1.body);
  check('refusal is one short line', o1.body.reply.trim() === 'معلش، أنا هنا للطلبات والشكاوى بس.', o1.body.reply);
  check('off-topic turn does not spend an order turn', o1.body.turns_left === typed.body.turns_left, [typed.body.turns_left, o1.body.turns_left]);
  check('strike 1 recorded', o1.body.offtopic_strikes === 1 && o1.body.strikes_left === 2, o1.body);

  const o2 = await textTurn(s1.base, sid2, 'مين اول رئيس لمصر؟');
  check('strike 2 recorded', o2.body.offtopic_strikes === 2, o2.body);

  const o3 = await textTurn(s1.base, sid2, 'اكتبلي كود بايثون للفاكتوريل');
  check('strike 3 closes the session', o3.body.offtopic_strikes === 3 && o3.body.session_finished === true, o3.body);
  check('closing line is added after the refusal', /وقفنا هنا/.test(o3.body.reply), o3.body.reply);

  const o4 = await textTurn(s1.base, sid2, 'عايز كشري');
  check('closed session refuses the next turn', o4.status === 429 && o4.body.blocked === 'session', { status: o4.status, blocked: o4.body.blocked });

  /* ================================================================ */
  console.log('\n[4] static frontend');
  const page = await fetch(s1.base + '/').then((r) => r.text());
  const js = await fetch(s1.base + '/app.js').then((r) => r.text());
  check('page renders the confirm button', page.includes('تأكيد الطلب'));
  check('page renders the sample order block', page.includes('sample-order'));
  check('page renders the checkout form', /id="checkoutForm"/.test(page) && /name="phone"/.test(page));
  check('app.js has no GROQ key or Groq URL', !/GROQ_API_KEY|api\.groq\.com/.test(js));
  check('app.js uses MediaRecorder and speechSynthesis', /MediaRecorder/.test(js) && /speechSynthesis/.test(js));
} finally {
  s1.child.kill();
}

/* ================================================================== */
console.log('\n[5] global daily cap (DAILY_API_CAP=9, reserve 3 -> third turn blocked)');
const srvCap = await startServer({ DAILY_API_CAP: '9', DAILY_API_RESERVE: '3' });
try {
  const sess = await newSession(srvCap.base);
  const sid = sess.body.session_id;
  const a = await voiceTurn(srvCap.base, sid);
  const b = await voiceTurn(srvCap.base, sid);
  check('turns 1 and 2 fit under the cap', a.status === 200 && b.status === 200, [a.status, b.status]);
  check('2 turns used 6 simulated API calls', b.body.limits.api_remaining === 3, b.body.limits);

  const c = await voiceTurn(srvCap.base, sid);
  check('turn 3 is refused with 429 global', c.status === 429 && c.body.blocked === 'global', { status: c.status, blocked: c.body.blocked });
  check('cap message tells the visitor the demo is done for today', /الاستخدام اليومي/.test(c.body.reply), c.body.reply);
  check('cap response sets demo_finished', c.body.demo_finished === true);
  check('menu still served while capped', (await fetch(srvCap.base + '/api/menu').then(json)).body.items.length === 8);
} finally {
  srvCap.child.kill();
}

/* ================================================================== */
console.log('\n[6] repeat off-topic sessions: 1 hour cooldown, then the rest of the day');
const srvCd = await startServer({ SESSIONS_PER_IP_PER_DAY: '5' });
try {
  const burn = async (sid) => {
    for (let i = 0; i < 3; i++) await textTurn(srvCd.base, sid, OFF_TOPIC);
  };

  const a = await newSession(srvCd.base);
  await burn(a.body.session_id);
  const b = await newSession(srvCd.base);
  const afterTwo = await burn(b.body.session_id);

  const blocked = await newSession(srvCd.base);
  check('after 2 off-topic sessions a new session is blocked', blocked.status === 429 && blocked.body.blocked === 'cooldown', { status: blocked.status, blocked: blocked.body.blocked });
  check('first cooldown is the 1-hour one', blocked.body.cooldown_scope === 'hour', blocked.body);

  const turnBlocked = await textTurn(srvCd.base, a.body.session_id, 'عايز كشري');
  check('existing sessions are blocked too', turnBlocked.status === 429 && turnBlocked.body.blocked === 'cooldown', { status: turnBlocked.status, blocked: turnBlocked.body.blocked });

  // simulate the hour passing, then come back and do it again
  const d = new Database(srvCd.dbPath);
  d.prepare('UPDATE ip_cooldowns SET until_ts = ?').run(Date.now() - 1000);
  d.close();

  const c = await newSession(srvCd.base);
  check('after the hour the visitor can start a session again', c.body.ok === true, c.body);
  const retry = await textTurn(srvCd.base, c.body.session_id, OFF_TOPIC);
  check('the first off-topic turn after the hour gets the short refusal', retry.body.off_topic === true, retry.body);

  const dayBlocked = await newSession(srvCd.base);
  check('continuing after the hour blocks for the rest of the day', dayBlocked.status === 429 && dayBlocked.body.blocked === 'cooldown' && dayBlocked.body.cooldown_scope === 'day', dayBlocked.body);
  check('day block message says try tomorrow', /بكرة/.test(dayBlocked.body.message || ''), dayBlocked.body.message);

  const dayTurn = await textTurn(srvCd.base, c.body.session_id, 'عايز كشري');
  check('the open session is blocked for the day too', dayTurn.status === 429 && dayTurn.body.cooldown_scope === 'day', dayTurn.body);
} finally {
  srvCd.child.kill();
}

console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILURES') + ': ' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail === 0 ? 0 : 1);
