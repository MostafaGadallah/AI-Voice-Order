'use strict';
const config = require('./config');
const db = require('./db');
const limits = require('./limits');
const groq = require('./groq');
const mock = require('./mock');
const { ALIASES_BY_ID } = require('./menu');

const MAX_TOOL_ROUNDS = 3;
const HISTORY_LIMIT = 12; // messages kept between turns (6 exchanges)

const OFFTOPIC_REPLY = 'معلش، أنا هنا للطلبات والشكاوى بس.';
const OFFTOPIC_CLOSING = 'خلاص، وقفنا هنا. الديمو ده للطلبات بس.';

const ITEM_IDS = db.getMenu().map((i) => i.id);

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_menu',
      description:
        'بيرجع المنيو الحالي بالأسعار بالجنيه وحالة التوفر (available). استخدمها لو محتاج تتأكد من سعر أو صنف قبل ما ترد.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_to_cart',
      description:
        'بيضيف صنف لسلة الطلب ويحسب الإجمالي على السيرفر. الكمية هي الكمية النهائية المطلوبة للصنف ده (مش إضافة على الموجود). بيرجع خطأ لو الصنف مش موجود أو نفذت.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string', enum: ITEM_IDS, description: 'معرّف الصنف من المنيو' },
          quantity: { type: 'integer', minimum: 1, maximum: 10, description: 'الكمية المطلوبة' },
          note: {
            type: 'string',
            description: 'ملاحظة على الصنف زي «سبايسي» أو «وسط» أو «بدون بصل». سيبها فاضية لو مفيش.',
          },
        },
        required: ['item_id', 'quantity'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'flag_off_topic',
      description:
        'ناديها لو كلام العميل خارج نطاق الطلبات والشكاوى (معلومات عامة، أسئلة عن العالم، دردشة، مساعدة في حاجة تانية). بعدها ارفضه في جملة واحدة قصيرة.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
];

/* ---------------- scope guard ---------------- */

const norm = mock.norm;

const ORDER_WORDS = [
  'عايز', 'عاوز', 'هات', 'اطلب', 'ضيف', 'زود', 'شيل', 'الغي', 'احجز', 'حساب',
  'فاتوره', 'اوردر', 'طلب', 'توصيل', 'دليفري', 'منيو', 'اكل', 'مطعم', 'سعر',
  'بكام', 'كام', 'شكوى', 'زحمه', 'متاخر', 'بارد', 'بايت', 'غلط', 'مشكله',
  'تعويض', 'استرجاع', 'دفعت', 'ميعاد', 'جاهز', 'وصل',
];

const QUESTION_WORDS = [
  'ايه', 'ليه', 'ليش', 'مين', 'امتي', 'فين', 'هل', 'ازاي', 'عرفني', 'اشرح',
  'فسر', 'اكتب', 'كود', 'برمجه', 'احسب', 'ترجم',
];

const MENU_WORDS = db
  .getMenu()
  .flatMap((it) => [it.name, ...(ALIASES_BY_ID[it.id] || [])])
  .map(norm);

const hasAny = (t, words) => words.some((w) => t.includes(w));

// Cheap pre-check that runs before any Groq call: a question with no menu item,
// no order verb and no complaint wording is out of scope, so it never reaches
// the model. Everything else goes to the model, which can flag it with a tool.
function looksOffTopic(text) {
  const t = norm(text);
  if (!t) return false;
  if (hasAny(t, MENU_WORDS)) return false;
  if (hasAny(t, ORDER_WORDS.map(norm))) return false;
  if (!hasAny(t, QUESTION_WORDS.map(norm))) return false;
  return true;
}

function cooldownMessage(cd) {
  if (!cd) return '';
  if (cd.scope === 'day') {
    return 'الحساب ده موقوف لباقي اليوم بعد محاولات متكررة خارج نطاق الطلبات. جرّب بكرة.';
  }
  return 'الحساب ده موقوف مؤقتًا بعد محاولات خارج نطاق الطلبات. جرّب تاني بعد ' + cd.minutes_left + ' دقيقة.';
}

/* ---------------- prompt + tools ---------------- */

function menuForPrompt() {
  const lines = db.getMenu().map((it) => {
    const opts = it.options.length ? ' — اختيارات: ' + it.options.join('/') : '';
    return '- ' + it.id + ': ' + it.name + ' — ' + it.price + ' جنيه — ' + (it.available ? 'متاح' : 'نفذت') + opts;
  });
  return lines.join('\n');
}

function systemPrompt() {
  return [
    'انت مساعد صوتي في ' + config.RESTAURANT_NAME + '، بتكلم العملاء بالمصري.',
    'كلامك بيتقرا بصوت عالي، فخلي الرد جملة أو جملتين قصيرين، من غير إيموجي ومن غير رموز ماركداون.',
    '',
    'نطاقك: الطلبات والشكاوى بس. أي حاجة تانية (معلومات عامة، أسئلة عن العالم، دردشة، مساعدة في شغل أو كود) ارفضها في جملة واحدة قصيرة: «معلش، أنا هنا للطلبات والشكاوى بس.» ونادي أداة flag_off_topic. متجاوبش على السؤال نفسه ولا تشرح.',
    '',
    'قواعد:',
    '1. الأسعار والإجمالي من المنيو أو من نتيجة أداة add_to_cart بس. ممنوع تخترع سعر أو تحسب الإجمالي بنفسك.',
    '2. استخدم add_to_cart لكل صنف العميل يطلبه، وهي اللي بترجع الإجمالي الصحيح.',
    '3. الصنف اللي مكتوب عليه «نفذت» قول للعميل إنه ناقص النهاردة واقترح بديل متاح، ومتحاولش تضيفه.',
    '4. لو ناقص حاجة مهمة (الكمية، درجة الشطة في الكشري، مشروب) اسأل سؤال واحد بس في الرد.',
    '5. لو العميل طلب حاجة مش في المنيو، قوله إنها مش عندنا واذكر اللي متاح.',
    '6. لو عنده شكوى (الأكل بارد، الطلب اتأخر، طلب غلط) اسمعها، اعتذر بجملة، قوله إنها اتسجلت وهنراجعها.',
    '7. بيانات التوصيل (الاسم، الموبايل، العنوان) بتتجمع في الفورم اللي على الشاشة قبل التأكيد، فمتطلبهاش في الكلام؛ لما تخلص قوله يدوس «تأكيد الطلب».',
    '8. متقولش إنك موديل ذكاء اصطناعي أو إنك بتقرا من قاعدة بيانات.',
    '',
    'المنيو دلوقتي (السعر بالجنيه المصري):',
    menuForPrompt(),
  ].join('\n');
}

function toolResultFor(name, args, sessionId) {
  if (name === 'get_menu') {
    return {
      ok: true,
      currency: 'EGP',
      items: db.getMenu().map((it) => ({
        item_id: it.id,
        name: it.name,
        price: it.price,
        available: it.available,
        options: it.options,
      })),
    };
  }

  if (name === 'add_to_cart') {
    const item = db.getItem(String(args.item_id || ''));
    if (!item) {
      return { ok: false, error: 'unknown_item', message: 'الصنف ده مش في المنيو.' };
    }
    if (!item.available) {
      return {
        ok: false,
        error: 'out_of_stock',
        message: item.name + ' نفذت النهاردة.',
        available_alternatives: db.getMenu().filter((i) => i.available).map((i) => i.name),
      };
    }
    const qty = Math.min(10, Math.max(1, Math.floor(Number(args.quantity) || 1)));
    const note = args.note ? String(args.note).slice(0, 60) : null;
    db.addToCart(sessionId, item.id, qty, note);
    const cart = db.getCart(sessionId);
    return {
      ok: true,
      currency: 'EGP',
      added: { item_id: item.id, name: item.name, quantity: qty, unit_price: item.price, note },
      cart: cart.items.map((i) => ({
        item_id: i.id,
        name: i.name,
        quantity: i.qty,
        note: i.note,
        unit_price: i.price,
        line_total: i.line_total,
      })),
      total: cart.total,
    };
  }

  return { ok: false, error: 'unknown_tool', message: 'الأداة دي مش موجودة.' };
}

function cleanReply(text) {
  return String(text || '')
    .replace(/[*_#`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// The model is told never to do the math, but if it forgets to say the total we
// add the server's own number instead of trusting whatever it typed.
function ensureTotal(reply, cart) {
  if (!cart.items.length) return reply;
  const digits = String(cart.total);
  if (reply.includes(digits)) return reply;
  return (reply + ' الإجمالي ' + digits + ' جنيه.').trim();
}

function cartFallbackReply(cart) {
  if (!cart.items.length) {
    return 'معلش، محتاج أعرف تحب تطلب إيه من المنيو.';
  }
  const names = cart.items.map((i) => i.name + ' × ' + i.qty).join('، ');
  return 'تمام، الطلب فيه ' + names + '. الإجمالي ' + cart.total + ' جنيه. دوس زرار «تأكيد الطلب» لو خلصت.';
}

async function runAgent({ sessionId, transcript, history }) {
  const messages = [{ role: 'system', content: systemPrompt() }, ...history, { role: 'user', content: transcript }];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const msg = await groq.chat(messages, TOOLS);
    const calls = msg.tool_calls || [];

    if (calls.length) {
      // Out of scope: stop here, answer with the fixed line, spend no more calls.
      if (calls.some((c) => c.function.name === 'flag_off_topic')) {
        return { offTopic: true, reply: OFFTOPIC_REPLY };
      }

      messages.push({
        role: 'assistant',
        content: msg.content || null,
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.function.name, arguments: c.function.arguments || '{}' },
        })),
      });
      for (const call of calls) {
        let args = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = {};
        }
        const result = toolResultFor(call.function.name, args, sessionId);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: JSON.stringify(result),
        });
      }
      continue;
    }

    return { offTopic: false, reply: cleanReply(msg.content) };
  }

  // Tool loop did not settle: answer from the server's cart instead of guessing.
  return { offTopic: false, reply: cartFallbackReply(db.getCart(sessionId)) };
}

/* ---------------- messages ---------------- */

const MESSAGES = {
  global:
    'الديمو وصل لحد الاستخدام اليومي المجاني بتاعه، فمش هقدر أرد بصوت دلوقتي. المنيو تحت قدامك، وتحت شرح للمحادثة اللي بيعملها الديمو.',
  session:
    'الجلسة دي خلصت (٨ رسائل لكل زائر). تقدر تأكد الطلب اللي في السلة، أو تفتح الصفحة تاني بعد شوية.',
  missingKey:
    'مفيش GROQ_API_KEY في ملف .env، فالديمو مش قادر يكلم Groq. حط المفتاح وأعد تشغيل السيرفر، أو شغّله بـ MOCK=1.',
  groqLimit: 'الحد المجاني بتاع Groq اتخطى دلوقتي. استنى دقيقة وجرب تاني.',
  groqAuth: 'مفتاح Groq مش مقبول. راجع المفتاح في ملف .env.',
  empty: 'معلش مسمعتش حاجة واضحة. جرّب تاني وأنا سامعك.',
  generic: 'حصلت مشكلة مؤقتة في الموديل. جرّب تاني بعد لحظة.',
};

function voiceLimitMessage(ip) {
  const mins = limits.voiceResetMinutes(ip);
  return (
    'وصلت لحد الرسائل الصوتية في الساعة (' +
    limits.CFG.voicePerIpHour +
    ' رسائل). جرّب تاني بعد ' +
    mins +
    ' دقيقة، أو اكتب طلبك في الخانة تحت.'
  );
}

function errorReply(err) {
  if (err.code === 'missing_api_key') return MESSAGES.missingKey;
  if (err.code === 'api_cap') return MESSAGES.global;
  if (err.status === 401 || err.status === 403) return MESSAGES.groqAuth;
  if (err.status === 429) return MESSAGES.groqLimit;
  return MESSAGES.generic;
}

function basePayload(session, extra) {
  const turnsLeft = Math.max(0, limits.CFG.sessionMaxTurns - session.turns);
  return {
    ok: true,
    mode: config.MOCK ? 'mock' : 'live',
    session_id: session.id,
    transcript: '',
    reply: '',
    cart: db.getCart(session.id),
    turns_left: turnsLeft,
    offtopic_strikes: session.offtopic || 0,
    session_finished: turnsLeft === 0 || !!session.finished,
    demo_finished: false,
    ...extra,
  };
}

/* ---------------- the turn ---------------- */

async function runTurn({ sessionId, ip, audio, mimeType, text }) {
  const session = db.getSession(sessionId);
  if (!session) {
    const err = new Error('session_not_found');
    err.code = 'session_not_found';
    err.status = 404;
    throw err;
  }

  const cooldown = limits.activeCooldown(ip);
  if (cooldown) {
    return {
      ...basePayload(session),
      ok: false,
      blocked: 'cooldown',
      reply: cooldownMessage(cooldown),
      cooldown_scope: cooldown.scope,
      cooldown_minutes: cooldown.minutes_left,
    };
  }

  if (session.finished || session.turns >= limits.CFG.sessionMaxTurns) {
    db.finishSession(sessionId);
    return {
      ...basePayload(session, { turns_left: 0, session_finished: true }),
      ok: false,
      blocked: 'session',
      reply: MESSAGES.session,
    };
  }

  if (limits.apiBlocked()) {
    return {
      ...basePayload(session),
      ok: false,
      blocked: 'global',
      reply: MESSAGES.global,
      demo_finished: true,
    };
  }

  let transcript = String(text || '').trim();
  const isVoice = !transcript;

  if (isVoice && (!audio || !audio.length)) {
    return { ok: false, blocked: 'bad_request', reply: 'مفيش صوت ولا نص في الطلب.', cart: db.getCart(sessionId) };
  }

  if (isVoice) {
    if (limits.voiceBlocked(ip)) {
      return {
        ...basePayload(session),
        ok: false,
        blocked: 'voice',
        reply: voiceLimitMessage(ip),
      };
    }
    limits.recordVoice(ip);
    if (config.MOCK) {
      limits.recordApiCalls(1); // simulated transcription call
      transcript = mock.scriptFor(session.turns);
    } else {
      try {
        transcript = await groq.transcribe(audio, mimeType);
      } catch (err) {
        const blocked = err.code === 'api_cap' ? 'global' : 'stt';
        return {
          ...basePayload(session),
          ok: false,
          blocked,
          mode: 'live',
          reply: errorReply(err),
          demo_finished: blocked === 'global',
        };
      }
    }
  }

  if (!transcript) {
    return basePayload(session, { reply: MESSAGES.empty });
  }

  // ---- scope guard ----
  const strike = () => {
    db.bumpOffTopic(sessionId);
    limits.recordOffTopic(ip);
    const fresh = db.getSession(sessionId);
    const strikes = fresh.offtopic || 0;
    limits.evaluateCooldown(ip);
    const closed = strikes >= limits.CFG.offtopicSessionLimit;
    if (closed) db.finishSession(sessionId);
    return {
      ...basePayload(fresh, {
        transcript,
        reply: closed ? OFFTOPIC_REPLY + ' ' + OFFTOPIC_CLOSING : OFFTOPIC_REPLY,
        offtopic_strikes: strikes,
        session_finished: closed || !!fresh.finished,
      }),
      off_topic: true,
      strikes_left: Math.max(0, limits.CFG.offtopicSessionLimit - strikes),
    };
  };

  if (looksOffTopic(transcript)) {
    return strike();
  }

  // ---- model ----
  const history = JSON.parse(session.history || '[]');
  let result;

  if (config.MOCK) {
    limits.recordApiCalls(2); // simulated chat completion(s)
    const state = JSON.parse(session.state || '{}');
    const mocked = mock.mockTurn({ transcript, sessionId, state });
    db.setState(sessionId, mocked.state);
    result = { offTopic: false, reply: mocked.reply };
  } else {
    try {
      result = await runAgent({ sessionId, transcript, history });
    } catch (err) {
      console.error('[agent] model error:', err.code || '', err.message);
      const blocked = err.code === 'api_cap' ? 'global' : 'model';
      return {
        ...basePayload(session),
        ok: false,
        blocked,
        mode: 'live',
        transcript,
        reply: errorReply(err),
        demo_finished: blocked === 'global',
      };
    }
  }

  if (result.offTopic) {
    return strike();
  }

  let reply = result.reply;
  const newCart = db.getCart(sessionId);
  reply = ensureTotal(cleanReply(reply), newCart);

  const nextHistory = [
    ...history,
    { role: 'user', content: transcript },
    { role: 'assistant', content: reply },
  ].slice(-HISTORY_LIMIT);
  db.setHistory(sessionId, nextHistory);
  db.addTurn(sessionId);

  const turnsLeft = Math.max(0, limits.CFG.sessionMaxTurns - (session.turns + 1));
  if (turnsLeft === 0) {
    db.finishSession(sessionId);
    reply += ' ده آخر رد في الديمو، لو حابب تأكد الطلب دوس زرار التأكيد.';
  }

  return {
    ...basePayload(session, {
      transcript,
      reply,
      cart: newCart,
      turns_left: turnsLeft,
      session_finished: turnsLeft === 0,
      offtopic_strikes: db.getSession(sessionId).offtopic || 0,
    }),
    limits: { api_remaining: limits.apiRemaining(), voice_remaining: limits.voiceRemaining(ip) },
  };
}

module.exports = { runTurn, systemPrompt, TOOLS, looksOffTopic, OFFTOPIC_REPLY };
