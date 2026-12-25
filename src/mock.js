'use strict';
// MOCK=1 stand-in for the LLM: rule-based, canned replies, zero API calls.
// It exercises the same server-side cart/price/stock rules the real agent uses.
const { ALIASES_BY_ID } = require('./menu');
const db = require('./db');

// What the "microphone" says, one line per turn, when MOCK=1 (no real STT).
const SCRIPT = [
  'عايز كشري',
  'سبايسي',
  'وكمان كولا',
  'وعايز عصير مانجة',
  'وواحد حواوشي',
  'تمام كده',
  'شكرا يا باشا',
  'أيوه',
];

const scriptFor = (turnIndex) => SCRIPT[turnIndex % SCRIPT.length];

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const WORD_QTY = {
  واحد: 1, واحده: 1, اتنين: 2, اتنينه: 2, تلاته: 3, تلات: 3, اربعه: 4, اربع: 4,
  خمسه: 5, خمس: 5, سته: 6, ست: 6, سبعه: 7, سبع: 7, تمانيه: 8, تمانيه: 8,
  تسعه: 9, تسع: 9, عشره: 10, عشر: 10,
};

function norm(s) {
  return String(s || '')
    .replace(/[\u0617-\u061A\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseQty(t) {
  const m = t.match(/\b(\d{1,2})\b/);
  if (m) return Math.min(10, Math.max(1, parseInt(m[1], 10)));
  for (const [word, n] of Object.entries(WORD_QTY)) {
    if (new RegExp('(^|\\s)' + word + '($|\\s)').test(t)) return n;
  }
  return 1;
}

const SPICY = /(سبايسي|شطه|شطشطه|حار)/;
const MILD = /(وسط|عادي|هادي|مش حار|بدون شطه)/;
const THANKS = /(شكرا|تسلم|شكراً)/;
const CONFIRM = /(تمام كده|خلص|كفايه|اكد|اطلب|يلا بينا|ماشي كده)/;

function noteFor(item, t) {
  if (item.id === 'koshary') {
    if (SPICY.test(t)) return 'سبايسي';
    if (MILD.test(t)) return 'وسط';
  }
  if (item.id === 'cola' && /(بارد|ساقع|مثلج)/.test(t)) return 'باردة';
  return null;
}

function mockTurn({ transcript, sessionId, state }) {
  const t = norm(transcript);
  const menu = db.getMenu();
  const st = { spiceFor: null, askedDrink: false, ...(state || {}) };
  const lines = [];
  let progressed = false;

  // 1. Was the assistant waiting on a spice answer?
  if (st.spiceFor) {
    const item = menu.find((i) => i.id === st.spiceFor);
    if (item && (SPICY.test(t) || MILD.test(t))) {
      const note = SPICY.test(t) ? 'سبايسي' : 'وسط';
      db.setNote(sessionId, item.id, note);
      lines.push('تمام، ' + item.name + ' ' + note + '.');
      st.spiceFor = null;
      progressed = true;
    }
  }

  // 2. Which menu items did they name?
  const hits = [];
  for (const it of menu) {
    const aliases = (ALIASES_BY_ID[it.id] || [it.name]).map(norm);
    if (aliases.some((a) => t.includes(a))) hits.push(it);
  }

  const qty = parseQty(t);
  for (const it of hits.slice(0, 3)) {
    if (!it.available) {
      lines.push('للأسف ' + it.name + ' نفذت النهاردة.');
      progressed = true;
      continue;
    }
    const note = noteFor(it, t);
    db.addToCart(sessionId, it.id, qty, note);
    lines.push(it.name + ' × ' + qty + ' اتضاف للطلب.');
    progressed = true;
    if (it.id === 'koshary' && !note) {
      st.spiceFor = 'koshary';
      lines.push('سبايسي ولا لأ؟');
    }
  }

  const cartNow = db.getCart(sessionId);
  const hasDrink = cartNow.items.some((i) => i.id === 'cola' || i.id === 'mango');

  // 3. Confirm request, thanks, drink upsell, fallback.
  if (!hits.length && !st.spiceFor && CONFIRM.test(t)) {
    lines.push(
      cartNow.items.length
        ? 'تمام. دوس زرار «تأكيد الطلب» تحت وأنا أطلعلك الفاتورة.'
        : 'سلة الطلب فاضية. تحب تطلب إيه من المنيو؟'
    );
  } else if (!hits.length && !st.spiceFor && THANKS.test(t)) {
    lines.push('العفو يا باشا. لو عايز حاجة تانية أنا موجود.');
  }

  if (progressed && !st.spiceFor && !st.askedDrink && !hasDrink) {
    st.askedDrink = true;
    lines.push('تحب معاه حاجة تشربها؟');
  }

  if (!lines.length) {
    lines.push('معلش مفهمتش. عندنا كشري وحواوشي وشيش طاووق وكفتة وطعمية وكولا. تحب تطلب إيه؟');
  }

  const cart = db.getCart(sessionId);
  let reply = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (cart.items.length && !reply.includes(String(cart.total))) {
    reply += ' الإجمالي لحد دلوقتي ' + cart.total + ' جنيه.';
  }

  return { reply: reply.slice(0, 400), state: st };
}

module.exports = { mockTurn, scriptFor, norm, parseQty };
