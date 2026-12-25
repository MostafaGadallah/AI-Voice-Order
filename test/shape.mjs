// Verifies the REAL Groq request shapes (no key, no network) against a local
// stub that speaks the same OpenAI-compatible protocol as api.groq.com.
//   node test/shape.mjs      (or: npm run test:shape)
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 600) : ''));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- fake Groq ---------------- */

function startStub() {
  const requests = [];
  let script = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const rec = { url: req.url, headers: req.headers, body, at: Date.now() };
      requests.push(rec);
      const isAudio = req.url.includes('/audio/transcriptions');
      const step = script[0];
      const reply = isAudio ? step.audio : step.chat(rec, requests);
      res.writeHead(reply.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body || reply));
      if (!isAudio && !step.sticky) script.shift();
      if (!isAudio && step.sticky) script[0] = { audio: script[0].audio, chat: script[0].chat };
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        set: (steps) => {
          script = steps.slice();
        },
        close: () => server.close(),
      });
    });
  });
}

const chatCall = (message) => ({ body: { choices: [{ index: 0, message }] } });
const toolCall = (name, args, id = 'call_1') =>
  chatCall({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });

async function startApp(env) {
  const port = 5100 + Math.floor(Math.random() * 800);
  const dir = mkdtempSync(path.join(tmpdir(), 'vmenu-shape-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, MOCK: '0', PORT: String(port), DB_PATH: path.join(dir, 'app.db'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return { base, child, log: () => log };
    } catch {}
    await sleep(250);
  }
  child.kill();
  throw new Error('app did not start:\n' + log);
}

const json = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });
const voiceTurn = (base, sid) =>
  fetch(base + '/api/turn/voice', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'X-Session-Id': sid },
    body: AUDIO,
  }).then(json);
const newSession = (base) => fetch(base + '/api/session', { method: 'POST' }).then(json);

/* ================================================================== */
console.log('\n[1] transcription + tool-calling shapes (live path, stubbed Groq)');
const stub = await startStub();
const app = await startApp({ GROQ_API_KEY: 'test-key-123', GROQ_BASE_URL: 'http://127.0.0.1:' + stub.port + '/openai/v1' });

try {
  const health = await fetch(app.base + '/api/health').then(json);
  check('app reports live mode with the configured model', health.body.mode === 'live' && health.body.model === 'openai/gpt-oss-120b', health.body);

  stub.set([
    { audio: { body: { text: 'عايز اتنين كشري سبايسي' } }, chat: () => toolCall('add_to_cart', { item_id: 'koshary', quantity: 2, note: 'سبايسي' }) },
    { audio: null, chat: () => chatCall({ role: 'assistant', content: 'تمام، اتنين كشري سبايسي. الإجمالي 90 جنيه. تحب تشرب حاجة؟' }) },
  ]);

  const sess = await newSession(app.base);
  const turn = await voiceTurn(app.base, sess.body.session_id);
  check('turn succeeded in live mode', turn.status === 200 && turn.body.ok === true, turn.body);
  check('transcript came from the stub transcription', turn.body.transcript === 'عايز اتنين كشري سبايسي', turn.body.transcript);
  check('cart came from the tool result: 2x koshary = 90', turn.body.cart.items.length === 1 && turn.body.cart.items[0].qty === 2 && turn.body.cart.total === 90, turn.body.cart);
  check('spice note reached the cart', turn.body.cart.items[0].note === 'سبايسي', turn.body.cart.items[0]);
  check('reply is the model text', /تحب تشرب/.test(turn.body.reply), turn.body.reply);

  const audioReq = stub.requests.find((r) => r.url.includes('/audio/transcriptions'));
  check('STT hit /openai/v1/audio/transcriptions', !!audioReq, stub.requests.map((r) => r.url));
  check('STT used multipart/form-data', /multipart\/form-data/.test(audioReq.headers['content-type'] || ''), audioReq.headers['content-type']);
  check('STT sent model=whisper-large-v3-turbo', /name="model"\r\n\r\nwhisper-large-v3-turbo/.test(audioReq.body), audioReq.body.slice(0, 400));
  check('STT sent language=ar', /name="language"\r\n\r\nar/.test(audioReq.body), audioReq.body.slice(0, 400));
  check('STT sent the browser blob as speech.webm', /filename="speech\.webm"/.test(audioReq.body));
  check('STT sent response_format=json', /name="response_format"\r\n\r\njson/.test(audioReq.body));
  check('STT carried the Bearer key server-side', audioReq.headers.authorization === 'Bearer test-key-123', audioReq.headers.authorization);

  const chats = stub.requests.filter((r) => r.url.includes('/chat/completions'));
  check('two chat calls were made (tool call + final answer)', chats.length === 2, chats.length);
  const first = JSON.parse(chats[0].body);
  check('chat hit /openai/v1/chat/completions with the gpt-oss model', chats[0].url === '/openai/v1/chat/completions' && first.model === 'openai/gpt-oss-120b', { url: chats[0].url, model: first.model });
  check('chat asked for tool_choice=auto', first.tool_choice === 'auto', first.tool_choice);
  check('chat set reasoning_effort=low for gpt-oss', first.reasoning_effort === 'low', first.reasoning_effort);
  check('chat capped output tokens', typeof first.max_completion_tokens === 'number', first.max_completion_tokens);
  const names = first.tools.map((t) => t.function.name);
  check('tools are get_menu, add_to_cart, flag_off_topic', JSON.stringify(names) === JSON.stringify(['get_menu', 'add_to_cart', 'flag_off_topic']), names);
  const addTool = first.tools.find((t) => t.function.name === 'add_to_cart');
  check('add_to_cart constrains item_id to real menu ids', addTool.function.parameters.properties.item_id.enum.includes('koshary') && addTool.function.parameters.properties.item_id.enum.includes('mango'), addTool.function.parameters.properties.item_id.enum);
  check('system prompt carries the menu with prices', /المنيو/.test(first.messages[0].content) && /45 جنيه/.test(first.messages[0].content), first.messages[0].content.slice(0, 200));
  check('system prompt carries the scope guard', /الطلبات والشكاوى/.test(first.messages[0].content));

  const second = JSON.parse(chats[1].body);
  const assistantMsg = second.messages.find((m) => m.role === 'assistant' && m.tool_calls);
  const toolMsg = second.messages.find((m) => m.role === 'tool');
  check('second call replays the assistant tool_calls', !!assistantMsg && assistantMsg.tool_calls[0].id === 'call_1', assistantMsg);
  check('second call sends the tool result with tool_call_id', !!toolMsg && toolMsg.tool_call_id === 'call_1', toolMsg);
  const toolPayload = JSON.parse(toolMsg.content);
  check('tool result carries the server-computed total', toolPayload.ok === true && toolPayload.total === 90, toolPayload);

  /* ---- sold out item ---- */
  console.log('\n[2] sold-out item: the tool refuses, the cart does not move');
  stub.set([
    { audio: { body: { text: 'وعايز عصير مانجة' } }, chat: () => toolCall('add_to_cart', { item_id: 'mango', quantity: 1 }) },
    { audio: null, chat: () => chatCall({ role: 'assistant', content: 'للأسف عصير مانجة نفذت النهاردة. تحب حاجة تانية؟' }) },
  ]);
  const soldOut = await voiceTurn(app.base, sess.body.session_id);
  check('sold-out turn still succeeds', soldOut.status === 200, soldOut.body);
  check('cart stayed at 2x koshary / 90', soldOut.body.cart.items.length === 1 && soldOut.body.cart.total === 90, soldOut.body.cart);
  const soldOutToolMsg = JSON.parse(
    JSON.parse(stub.requests.filter((r) => r.url.includes('/chat/completions')).pop().body).messages.find((m) => m.role === 'tool').content
  );
  check('tool result says out_of_stock', soldOutToolMsg.ok === false && soldOutToolMsg.error === 'out_of_stock', soldOutToolMsg);

  /* ---- off-topic: caught before the model ---- */
  console.log('\n[3] off-topic questions cost nothing (pre-filter) and strikes are recorded');
  const countChats = () => stub.requests.filter((r) => r.url.includes('/chat/completions')).length;
  const before = countChats();
  stub.set([
    { audio: { body: { text: 'قولي ايه اكبر بحر في العالم' } }, chat: () => chatCall({ role: 'assistant', content: 'المحيط الهادي.' }) },
    { audio: null, chat: () => chatCall({ role: 'assistant', content: 'المحيط الهادي.' }) },
  ]);
  const off = await voiceTurn(app.base, sess.body.session_id);
  check('a classic off-topic question never reaches the chat model', countChats() - before === 0, countChats() - before);
  check('reply is the fixed short refusal', off.body.reply.trim() === 'معلش، أنا هنا للطلبات والشكاوى بس.', off.body.reply);
  check('strike 1 recorded', off.body.offtopic_strikes === 1, off.body.offtopic_strikes);

  /* ---- off-topic: only the model can tell ---- */
  const before2 = countChats();
  stub.set([
    { audio: { body: { text: 'الفيزياء النووية موضوع جميل صح' } }, chat: () => toolCall('flag_off_topic', {}, 'call_off') },
    { audio: null, chat: () => chatCall({ role: 'assistant', content: 'أيوه موضوع جميل.' }) },
  ]);
  const flagged = await voiceTurn(app.base, sess.body.session_id);
  check('a model-flagged off-topic turn costs exactly one chat call', countChats() - before2 === 1, countChats() - before2);
  check('model text is replaced by the fixed refusal', flagged.body.reply.trim() === 'معلش، أنا هنا للطلبات والشكاوى بس.', flagged.body.reply);
  check('strike 2 recorded', flagged.body.offtopic_strikes === 2, flagged.body.offtopic_strikes);

  /* ---- bad key ---- */
  console.log('\n[4] Groq errors are mapped to a readable Arabic message');
  stub.set([
    { audio: { body: { text: 'عايز كشري' } }, chat: () => ({ status: 401, body: { error: { message: 'Invalid API Key' } } }) },
    { audio: null, chat: () => ({ status: 401, body: { error: { message: 'Invalid API Key' } } }) },
  ]);
  const bad = await voiceTurn(app.base, sess.body.session_id);
  check('401 is reported, not crashed', bad.status === 429 && bad.body.blocked === 'model', bad.body);
  check('401 message tells him to check the key', /مفتاح Groq/.test(bad.body.reply), bad.body.reply);
} finally {
  app.child.kill();
  stub.close();
}

/* ================================================================== */
console.log('\n[5] live mode without a key fails with a readable message');
const noKey = await startApp({ GROQ_API_KEY: '', GROQ_BASE_URL: 'http://127.0.0.1:1/openai/v1' });
try {
  const sess = await newSession(noKey.base);
  const res = await fetch(noKey.base + '/api/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sess.body.session_id, text: 'عايز كشري' }),
  }).then(json);
  check('turn is refused, not crashed', res.status === 429 && res.body.blocked === 'model', res.body);
  check('message names the missing GROQ_API_KEY', /GROQ_API_KEY/.test(res.body.reply), res.body.reply);
} finally {
  noKey.child.kill();
}

console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILURES') + ': ' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail === 0 ? 0 : 1);
