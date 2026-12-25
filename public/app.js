'use strict';

const el = {
  mic: document.getElementById('micBtn'),
  micHint: document.getElementById('micHint'),
  log: document.getElementById('log'),
  menuList: document.getElementById('menuList'),
  cartList: document.getElementById('cartList'),
  cartCount: document.getElementById('cartCount'),
  cartTotal: document.getElementById('cartTotal'),
  confirm: document.getElementById('confirmBtn'),
  banner: document.getElementById('banner'),
  turnChip: document.getElementById('turnChip'),
  modeChip: document.getElementById('modeChip'),
  typedForm: document.getElementById('typedForm'),
  typedInput: document.getElementById('typedInput'),
  sendBtn: document.getElementById('sendBtn'),
  sample: document.getElementById('sampleCard'),
  voiceNote: document.getElementById('voiceNote'),
  sheet: document.getElementById('checkoutSheet'),
  sheetOrder: document.getElementById('sheetOrder'),
  closeSheet: document.getElementById('closeSheet'),
  form: document.getElementById('checkoutForm'),
  formErr: document.getElementById('checkoutErr'),
  formSubmit: document.getElementById('checkoutSubmit'),
};

const state = {
  sessionId: null,
  mode: 'live',
  busy: false,
  recording: false,
  recorder: null,
  chunks: [],
  stream: null,
  stopTimer: null,
  voice: null,
  demoFinished: false,
  sessionFinished: false,
  ordered: false,
  noArabicVoiceWarned: false,
  restaurant: 'مطعم تجريبي',
  cart: { items: [], total: 0, count: 0 },
};

/* ---------- helpers ---------- */

const egp = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2)) + ' جنيه';

function banner(text, kind) {
  el.banner.textContent = text;
  el.banner.className = 'banner' + (kind === 'warn' ? ' warn' : '');
  el.banner.hidden = !text;
}

function bubble(text, who, tag) {
  const div = document.createElement('div');
  div.className = 'bubble ' + who;
  if (tag) {
    const t = document.createElement('span');
    t.className = 'tag';
    t.textContent = tag;
    div.appendChild(t);
  }
  div.appendChild(document.createTextNode(text));
  el.log.appendChild(div);
  // Keep the newest bubble above the fixed cart bar, but don't yank the page
  // down on load before the visitor has done anything.
  if (el.log.children.length > 1) {
    requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
  }
  return div;
}

// The confirm button depends on busy + cart, and busy changes outside
// renderCart (a turn finishing), so both paths go through here.
function updateConfirmState() {
  el.confirm.disabled = state.ordered || state.busy || !state.cart.items.length;
}

function setBusy(on, hint) {
  state.busy = on;
  el.sendBtn.disabled = on;
  el.mic.disabled = on || state.demoFinished || state.sessionFinished || !state.sessionId;
  el.micHint.textContent = hint || (state.recording ? 'بتسجل… اضغط عشان تبعت' : 'اضغط عشان تبدأ تسجيل');
  updateConfirmState();
}

/* ---------- speech ---------- */

function loadVoices() {
  if (!('speechSynthesis' in window)) return;
  const pick = () => {
    const voices = window.speechSynthesis.getVoices() || [];
    const arabic = voices.filter((v) => /^ar/i.test(v.lang));
    state.voice =
      arabic.find((v) => /ar[-_]EG/i.test(v.lang)) ||
      arabic.find((v) => /ar[-_]SA/i.test(v.lang)) ||
      arabic[0] ||
      null;
  };
  pick();
  window.speechSynthesis.onvoiceschanged = pick;
}

function primeSpeech() {
  // iOS only allows speech that starts inside a user gesture. Speaking an empty
  // utterance on the mic tap unlocks the later, network-delayed reply.
  try {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}

function speak(text) {
  if (!text || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (state.voice) {
      u.voice = state.voice;
      u.lang = state.voice.lang;
    } else {
      u.lang = 'ar-EG';
      if (!state.noArabicVoiceWarned) {
        state.noArabicVoiceWarned = true;
        el.voiceNote.textContent =
          'المتصفح ده مش لاقي صوت عربي، فالرد هيتقرا بصوت افتراضي. على ويندوز: Settings › Time & Language › Speech › Add voices › Arabic (Egypt).';
        el.voiceNote.hidden = false;
      }
    }
    u.rate = 0.98;
    u.pitch = 1;
    u.onstart = () => document.body.classList.add('speaking');
    u.onend = u.onerror = () => document.body.classList.remove('speaking');
    window.speechSynthesis.speak(u);
  } catch (e) {}
}

/* ---------- rendering ---------- */

function renderMenu(items) {
  el.menuList.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    li.className = 'menu-item' + (it.available ? '' : ' out');

    const left = document.createElement('div');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = it.name;
    if (!it.available) {
      const badge = document.createElement('span');
      badge.className = 'badge-out';
      badge.textContent = 'نفذت';
      name.appendChild(badge);
    }
    left.appendChild(name);

    if (it.options && it.options.length) {
      const opts = document.createElement('span');
      opts.className = 'opts';
      opts.textContent = it.options.join(' / ');
      left.appendChild(opts);
    }

    const price = document.createElement('span');
    price.className = 'price';
    price.textContent = egp(it.price);

    li.appendChild(left);
    li.appendChild(price);
    el.menuList.appendChild(li);
  }
}

function renderCart(cart) {
  if (!cart) return;
  state.cart = cart;
  el.cartList.innerHTML = '';
  for (const it of cart.items) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = it.name + ' × ' + it.qty;
    if (it.note) {
      const note = document.createElement('span');
      note.className = 'note';
      note.textContent = ' — ' + it.note;
      label.appendChild(note);
    }
    const amt = document.createElement('span');
    amt.className = 'amt';
    amt.textContent = egp(it.line_total);
    li.appendChild(label);
    li.appendChild(amt);
    el.cartList.appendChild(li);
  }
  el.cartCount.textContent = cart.items.length ? cart.items.length + ' صنف — ' + cart.count + ' قطعة' : 'مفيش حاجة لسه';
  el.cartTotal.textContent = egp(cart.total);
  updateConfirmState();
}

function renderChips(data) {
  if (typeof data.turns_left === 'number') {
    el.turnChip.textContent = data.turns_left > 0 ? 'فاضل ' + data.turns_left + ' رسائل' : 'الجلسة خلصت';
  }
}

function cartText() {
  const lines = state.cart.items.map((it) => {
    const note = it.note ? ' (' + it.note + ')' : '';
    return it.name + note + ' × ' + it.qty + ' = ' + egp(it.line_total);
  });
  lines.push('الإجمالي: ' + egp(state.cart.total));
  return lines.join('\n');
}

/* ---------- session ---------- */

async function startSession() {
  const res = await fetch('/api/session', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    banner(data.message || 'مش قادر أبدأ جلسة جديدة دلوقتي.', 'warn');
    state.demoFinished = !!data.demo_finished;
    el.sample.open = true;
    setBusy(false);
    return;
  }
  state.sessionId = data.session_id;
  state.mode = data.mode;
  el.modeChip.hidden = data.mode !== 'mock';
  el.mic.disabled = false;
  renderChips(data);
  bubble('أهلاً بيك في ' + state.restaurant + '. قولي عايز تطلب إيه؟', 'bot', 'المساعد');
}

/* ---------- turn handling ---------- */

function handleTurn(data, source) {
  if (data.transcript) bubble(data.transcript, 'you', source === 'typed' ? 'إنت كتبت' : 'إنت قلت');
  if (data.reply) bubble(data.reply, data.ok ? 'bot' : 'sys', data.ok ? 'المساعد' : '');
  if (data.cart) renderCart(data.cart);
  if (data.mode) {
    state.mode = data.mode;
    el.modeChip.hidden = data.mode !== 'mock';
  }
  renderChips(data);

  if (data.ok && data.reply) speak(data.reply);

  if (!data.ok && data.blocked === 'session') {
    state.sessionFinished = true;
    banner('الجلسة دي خلصت (٨ رسائل لكل زائر). تقدر تأكد الطلب اللي في السلة.', 'warn');
  }
  if (!data.ok && data.blocked === 'global') {
    state.demoFinished = true;
    banner('الديمو وصل لحد الاستخدام اليومي بتاعه. المنيو لسه قدامك، والمحادثة اللي تحت بتوضح إزاي بيشتغل.', 'warn');
    el.sample.open = true;
  }
  if (!data.ok && data.blocked === 'cooldown') {
    state.demoFinished = data.cooldown_scope === 'day';
    banner(data.reply, 'warn');
  }
  if (!data.ok && (data.blocked === 'voice' || data.blocked === 'stt' || data.blocked === 'model')) {
    banner(data.reply, 'warn');
  }
  if (data.session_finished) state.sessionFinished = true;
  setBusy(false);
  if (state.sessionFinished) el.mic.disabled = true;
}

async function postVoice(blob) {
  setBusy(true, 'بسمعك… بفهم الطلب');
  try {
    const res = await fetch('/api/turn/voice', {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/webm', 'X-Session-Id': state.sessionId },
      body: blob,
    });
    handleTurn(await res.json());
  } catch (err) {
    banner('مش قادر أوصل للسيرفر. اتأكد إنه شغال.', 'warn');
    setBusy(false);
  }
}

async function postText(text) {
  setBusy(true, 'بفهم الطلب…');
  try {
    const res = await fetch('/api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sessionId, text }),
    });
    handleTurn(await res.json(), 'typed');
  } catch (err) {
    banner('مش قادر أوصل للسيرفر. اتأكد إنه شغال.', 'warn');
    setBusy(false);
  }
}

/* ---------- recording ---------- */

function pickMime() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

async function startRecording() {
  primeSpeech();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    banner('المتصفح ده مش بيدعم التسجيل. استخدم خانة الكتابة تحت.', 'warn');
    return;
  }
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    banner('محتاج إذن المايك. من إعدادات المتصفح اسمح بالميكروفون للصفحة دي وجرب تاني.', 'warn');
    return;
  }

  const mime = pickMime();
  state.recorder = mime ? new MediaRecorder(state.stream, { mimeType: mime }) : new MediaRecorder(state.stream);
  state.chunks = [];
  state.recording = true;
  el.mic.classList.add('recording');
  el.micHint.textContent = 'بتسجل… اضغط عشان تبعت';

  state.recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) state.chunks.push(e.data);
  };
  state.recorder.onstop = () => {
    const type = state.recorder.mimeType || mime || 'audio/webm';
    const blob = new Blob(state.chunks, { type });
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
    state.recording = false;
    el.mic.classList.remove('recording');
    if (blob.size < 1200) {
      banner('التسجيل قصير أوي، جرّب تتكلم شوية أطول.', 'warn');
      setBusy(false);
      return;
    }
    postVoice(blob);
  };

  state.recorder.start();
  clearTimeout(state.stopTimer);
  state.stopTimer = setTimeout(() => {
    if (state.recording) stopRecording();
  }, 20000);
}

function stopRecording() {
  if (!state.recorder || state.recorder.state === 'inactive') return;
  state.recorder.stop();
  clearTimeout(state.stopTimer);
}

el.mic.addEventListener('click', () => {
  if (state.busy || state.demoFinished || state.sessionFinished || !state.sessionId) return;
  if (state.recording) stopRecording();
  else startRecording();
});

el.typedForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.typedInput.value.trim();
  if (!text || state.busy || !state.sessionId) return;
  el.typedInput.value = '';
  postText(text);
});

/* ---------- checkout ---------- */

function openCheckout() {
  if (state.busy || !state.sessionId || !state.cart.items.length) return;
  el.sheetOrder.textContent = cartText();
  el.formErr.hidden = true;
  el.formErr.textContent = '';
  el.form.querySelectorAll('.bad').forEach((n) => n.classList.remove('bad'));
  el.sheet.hidden = false;
  document.body.classList.add('sheet-open');
  const first = el.form.querySelector('input[name="name"]');
  if (first) setTimeout(() => first.focus(), 60);
}

function closeCheckout() {
  el.sheet.hidden = true;
  document.body.classList.remove('sheet-open');
}

el.confirm.addEventListener('click', openCheckout);
el.closeSheet.addEventListener('click', closeCheckout);
el.sheet.addEventListener('click', (e) => {
  if (e.target === el.sheet) closeCheckout();
});

el.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.busy) return;

  const fd = new FormData(el.form);
  const customer = {
    name: String(fd.get('name') || ''),
    phone: String(fd.get('phone') || ''),
    address: String(fd.get('address') || ''),
    email: String(fd.get('email') || ''),
  };

  el.form.querySelectorAll('.bad').forEach((n) => n.classList.remove('bad'));
  el.formErr.hidden = true;
  el.formSubmit.disabled = true;
  el.formSubmit.textContent = 'بسجل…';

  try {
    const res = await fetch('/api/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sessionId, customer }),
    });
    const data = await res.json();

    if (!data.ok) {
      const messages = [];
      if (data.errors) {
        for (const [field, msg] of Object.entries(data.errors)) {
          messages.push(msg);
          const input = el.form.querySelector('[name="' + field + '"]');
          if (input) input.classList.add('bad');
        }
      }
      if (!messages.length) messages.push(data.message || 'مش قادر أسجل الطلب.');
      el.formErr.textContent = messages.join('\n');
      el.formErr.hidden = false;
      return;
    }

    state.ordered = true;
    closeCheckout();
    el.confirm.classList.add('done');
    el.confirm.textContent = 'اتسجل ✓';
    el.confirm.disabled = true;
    bubble(data.order.summary, 'sys');
    speak('تم تسجيل طلبك رقم ' + data.order.seq + '. الإجمالي ' + data.order.total + ' جنيه. شكراً يا باشا.');
  } catch (err) {
    el.formErr.textContent = 'مش قادر أوصل للسيرفر.';
    el.formErr.hidden = false;
  } finally {
    el.formSubmit.disabled = false;
    el.formSubmit.textContent = 'أكد الطلب';
  }
});

/* ---------- boot ---------- */

(async function init() {
  loadVoices();
  try {
    const res = await fetch('/api/menu');
    const data = await res.json();
    if (data.restaurant) state.restaurant = data.restaurant;
    renderMenu(data.items || []);
  } catch (err) {
    banner('مش قادر أجيب المنيو من السيرفر.', 'warn');
  }
  await startSession();
})();
