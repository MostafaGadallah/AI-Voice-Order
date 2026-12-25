'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./src/config');
const db = require('./src/db');
const limits = require('./src/limits');
const { runTurn } = require('./src/agent');
const { validateCustomer } = require('./src/validate');

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: config.MOCK ? 'mock' : 'live',
    model: config.MOCK ? 'mock' : config.MODEL,
    stt: config.MOCK ? 'mock' : config.STT_MODEL,
    api_remaining: limits.apiRemaining(),
  });
});

app.get('/api/menu', (req, res) => {
  res.json({ ok: true, restaurant: config.RESTAURANT_NAME, items: db.getMenu() });
});

app.post('/api/session', (req, res) => {
  const ip = clientIp(req);

  const cooldown = limits.activeCooldown(ip);
  if (cooldown) {
    return res.status(429).json({
      ok: false,
      blocked: 'cooldown',
      message:
        cooldown.scope === 'day'
          ? 'الحساب ده موقوف لباقي اليوم بعد محاولات متكررة خارج نطاق الطلبات. جرّب بكرة.'
          : 'الحساب ده موقوف مؤقتًا بعد محاولات خارج نطاق الطلبات. جرّب تاني بعد ' + cooldown.minutes_left + ' دقيقة.',
      cooldown_scope: cooldown.scope,
      cooldown_minutes: cooldown.minutes_left,
      demo_finished: cooldown.scope === 'day',
    });
  }

  if (limits.sessionCreateBlocked(ip)) {
    return res.status(429).json({
      ok: false,
      blocked: 'sessions',
      message:
        'وصلت لحد الجلسات المسموح بيها من نفس الشبكة النهاردة (' +
        limits.CFG.sessionsPerIpPerDay +
        ' جلسات). جرّب تاني بكرة، أو شوف مثال المحادثة تحت.',
      demo_finished: true,
      limits: { api_remaining: limits.apiRemaining() },
    });
  }

  const id = crypto.randomUUID();
  db.createSession(id, ip);
  limits.recordSession(ip);

  res.json({
    ok: true,
    mode: config.MOCK ? 'mock' : 'live',
    session_id: id,
    turns_left: limits.CFG.sessionMaxTurns,
    limits: {
      api_remaining: limits.apiRemaining(),
      voice_remaining: limits.voiceRemaining(ip),
    },
  });
});

app.get('/api/session/:id', (req, res) => {
  const session = db.getSession(req.params.id);
  if (!session) return res.status(404).json({ ok: false, error: 'session_not_found' });
  res.json({
    ok: true,
    session_id: session.id,
    cart: db.getCart(session.id),
    turns_left: Math.max(0, limits.CFG.sessionMaxTurns - session.turns),
    session_finished: !!session.finished,
    order_id: session.order_id || null,
  });
});

app.post(
  '/api/turn/voice',
  express.raw({ type: () => true, limit: '12mb' }),
  wrap(async (req, res) => {
    const sessionId = String(req.headers['x-session-id'] || req.query.session_id || '');
    const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const mimeType = String(req.headers['content-type'] || 'audio/webm').split(';')[0].trim();

    const result = await runTurn({ sessionId, ip: clientIp(req), audio, mimeType });
    res.status(result.ok ? 200 : result.blocked === 'bad_request' ? 400 : 429).json(result);
  })
);

app.post(
  '/api/turn',
  wrap(async (req, res) => {
    const sessionId = String((req.body && req.body.session_id) || '');
    const text = String((req.body && req.body.text) || '');
    const result = await runTurn({ sessionId, ip: clientIp(req), text });
    res.status(result.ok ? 200 : result.blocked === 'bad_request' ? 400 : 429).json(result);
  })
);

app.post('/api/confirm', (req, res) => {
  const sessionId = String((req.body && req.body.session_id) || '');
  const session = db.getSession(sessionId);
  if (!session) return res.status(404).json({ ok: false, error: 'session_not_found' });

  const customer = validateCustomer(req.body && req.body.customer);
  if (!customer.ok) {
    return res.status(400).json({
      ok: false,
      error: 'invalid_customer',
      message: 'راجع بيانات التوصيل.',
      errors: customer.errors,
    });
  }

  if (session.order_id) {
    const existing = db.getOrder(session.order_id);
    if (existing) {
      return res.json({
        ok: true,
        already: true,
        order: {
          id: existing.id,
          seq: existing.seq,
          items: JSON.parse(existing.items),
          total: existing.total_cents / 100,
          summary: existing.summary,
          customer: {
            name: existing.name,
            phone: existing.phone,
            address: existing.address,
            email: existing.email || '',
          },
        },
      });
    }
  }

  const order = db.createOrder(session.id, customer.value);
  if (!order) {
    return res.status(400).json({ ok: false, error: 'empty_cart', message: 'سلة الطلب فاضية، اطلب حاجة الأول.' });
  }
  res.json({ ok: true, order });
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.use((err, req, res, next) => {
  console.error('[server]', err && (err.code || ''), err && err.message);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    ok: false,
    error: err.code || 'server_error',
    message: 'حصلت مشكلة في السيرفر. جرّب تاني.',
  });
});

const server = app.listen(config.PORT, () => {
  console.log('AI Voice Order on http://localhost:' + config.PORT + '  mode=' + (config.MOCK ? 'MOCK (no API calls)' : 'live (' + config.MODEL + ')'));
  if (!config.MOCK && !config.GROQ_API_KEY) {
    console.warn('! GROQ_API_KEY is empty: voice turns will fail until you add it to .env, or run with MOCK=1');
  }
  console.log('  daily Groq call cap: ' + limits.CFG.dailyApiCap + ' (stop when ' + limits.CFG.dailyApiReserve + ' left)');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => {
      try {
        db.db.close();
      } catch {}
      process.exit(0);
    });
  });
}

module.exports = app;
