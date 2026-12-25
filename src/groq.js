'use strict';
const config = require('./config');
const limits = require('./limits');

class GroqError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'GroqError';
    this.code = extra.code || 'groq_error';
    this.status = extra.status || 0;
    this.body = extra.body;
  }
}

const EXT = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

const extFor = (mime) => EXT[String(mime || '').split(';')[0].trim()] || 'webm';

async function groqFetch(pathname, init) {
  if (!config.GROQ_API_KEY) {
    throw new GroqError('GROQ_API_KEY is missing', { code: 'missing_api_key' });
  }
  limits.reserveApiCall(); // throws ApiCapError when the daily budget is spent

  let res;
  try {
    res = await fetch(config.GROQ_BASE + pathname, {
      ...init,
      headers: { Authorization: 'Bearer ' + config.GROQ_API_KEY, ...(init.headers || {}) },
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    throw new GroqError('network error: ' + err.message, { code: 'network_error' });
  }

  const raw = await res.text();
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { raw };
  }
  if (!res.ok) {
    throw new GroqError('Groq ' + res.status + ': ' + (body.error?.message || raw).slice(0, 300), {
      code: 'groq_http_' + res.status,
      status: res.status,
      body,
    });
  }
  return body;
}

// Speech to text: whisper-large-v3-turbo accepts webm/ogg/mp4/wav/mp3/flac and
// takes a `language` hint. The browser's MediaRecorder blob is passed straight
// through as multipart/form-data, exactly like the OpenAI audio API.
async function transcribe(buffer, mimeType) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'audio/webm' }), 'speech.' + extFor(mimeType));
  form.append('model', config.STT_MODEL);
  form.append('language', config.STT_LANGUAGE);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const body = await groqFetch('/audio/transcriptions', { method: 'POST', body: form });
  return String(body.text || '').trim();
}

// Chat completion with tool calling (OpenAI-compatible surface).
async function chat(messages, tools) {
  const payload = {
    model: config.MODEL,
    messages,
    temperature: 0.3,
    max_completion_tokens: 700,
    tool_choice: tools && tools.length ? 'auto' : undefined,
  };
  if (tools && tools.length) payload.tools = tools;
  // gpt-oss / qwen / minimax are reasoning models: keep the reasoning short so a
  // voice turn stays fast and cheap. Llama models reject the parameter.
  if (/gpt-oss|qwen|minimax|muse/i.test(config.MODEL)) payload.reasoning_effort = 'low';

  const body = await groqFetch('/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const msg = body.choices && body.choices[0] && body.choices[0].message;
  if (!msg) throw new GroqError('empty chat response', { code: 'empty_response', body });
  return msg;
}

module.exports = { transcribe, chat, GroqError, extFor };
