'use strict';
const { db } = require('./db');

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};

const CFG = {
  // Groq budget
  dailyApiCap: num(process.env.DAILY_API_CAP, 70),
  dailyApiReserve: num(process.env.DAILY_API_RESERVE, 8),
  // per visitor
  sessionMaxTurns: num(process.env.SESSION_MAX_TURNS, 8),
  sessionsPerIpPerDay: num(process.env.SESSIONS_PER_IP_PER_DAY, 3),
  voicePerIpHour: num(process.env.VOICE_PER_IP_HOUR, 10),
  // scope guard
  offtopicSessionLimit: num(process.env.OFFTOPIC_SESSION_LIMIT, 3),
  offtopicSessionsCooldown: num(process.env.OFFTOPIC_SESSIONS_COOLDOWN, 2),
  offtopicSessionsDay: num(process.env.OFFTOPIC_SESSIONS_DAY, 3),
  cooldownMinutes: num(process.env.COOLDOWN_MINUTES, 60),
};

const localDay = (d = new Date()) => d.toLocaleDateString('en-CA'); // YYYY-MM-DD, server timezone
const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const startOfTomorrow = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
};

const stmt = {
  usageGet: db.prepare('SELECT calls FROM api_usage WHERE day = ?'),
  usageBump: db.prepare(`
    INSERT INTO api_usage (day, calls) VALUES (?, ?)
    ON CONFLICT(day) DO UPDATE SET calls = calls + excluded.calls`),
  ipCount: db.prepare('SELECT COUNT(*) AS c FROM ip_events WHERE ip = ? AND kind = ? AND ts >= ?'),
  ipInsert: db.prepare('INSERT INTO ip_events (ip, kind, ts) VALUES (?, ?, ?)'),
  cooldownGet: db.prepare('SELECT ip, until_ts, scope, count FROM ip_cooldowns WHERE ip = ?'),
  cooldownSet: db.prepare(`
    INSERT INTO ip_cooldowns (ip, until_ts, scope, count, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ip) DO UPDATE SET until_ts = excluded.until_ts, scope = excluded.scope,
      count = excluded.count, created_at = excluded.created_at`),
  offtopicSessions: db.prepare(
    'SELECT COUNT(*) AS c FROM sessions WHERE ip = ? AND offtopic >= ? AND created_at >= ?'
  ),
};

/* ---------------- Groq daily budget ---------------- */

function apiUsed(day = localDay()) {
  const row = stmt.usageGet.get(day);
  return row ? row.calls : 0;
}

function apiRemaining() {
  return Math.max(0, CFG.dailyApiCap - apiUsed());
}

// Not enough budget left for a full turn (1 transcription + up to 3 chat calls).
function apiBlocked() {
  return apiRemaining() <= CFG.dailyApiReserve;
}

function recordApiCalls(n = 1) {
  stmt.usageBump.run(localDay(), n);
}

class ApiCapError extends Error {
  constructor() {
    super('daily_api_cap_reached');
    this.code = 'api_cap';
  }
}

// Called immediately before every outbound Groq request.
function reserveApiCall() {
  if (apiRemaining() <= 0) throw new ApiCapError();
  recordApiCalls(1);
}

/* ---------------- per-IP counters ---------------- */

const countIp = (ip, kind, since) => stmt.ipCount.get(ip, kind, since).c;
const recordIp = (ip, kind) => stmt.ipInsert.run(ip, kind, Date.now());

const voiceUsedLastHour = (ip) => countIp(ip, 'voice', Date.now() - 60 * 60 * 1000);
const voiceRemaining = (ip) => Math.max(0, CFG.voicePerIpHour - voiceUsedLastHour(ip));
const voiceBlocked = (ip) => voiceUsedLastHour(ip) >= CFG.voicePerIpHour;
const recordVoice = (ip) => recordIp(ip, 'voice');

function voiceResetMinutes(ip) {
  const row = db
    .prepare('SELECT ts FROM ip_events WHERE ip = ? AND kind = ? AND ts >= ? ORDER BY ts ASC LIMIT 1')
    .get(ip, 'voice', Date.now() - 60 * 60 * 1000);
  if (!row) return 0;
  return Math.max(1, Math.ceil((row.ts + 60 * 60 * 1000 - Date.now()) / 60000));
}

const sessionsToday = (ip) => countIp(ip, 'session', startOfToday());
const sessionCreateBlocked = (ip) => sessionsToday(ip) >= CFG.sessionsPerIpPerDay;
const recordSession = (ip) => recordIp(ip, 'session');

/* ---------------- scope guard: strikes and cooldowns ---------------- */

const recordOffTopic = (ip) => recordIp(ip, 'offtopic');

function offtopicSessionsToday(ip) {
  return stmt.offtopicSessions.get(ip, CFG.offtopicSessionLimit, startOfToday()).c;
}

function activeCooldown(ip) {
  const row = stmt.cooldownGet.get(ip);
  if (!row) return null;
  // Expired rows stay in the table: `count` remembers how many cooldowns this IP
  // already served, which is what turns the next offence into a day block.
  if (row.until_ts <= Date.now()) return null;
  return {
    scope: row.scope,
    until_ts: row.until_ts,
    minutes_left: Math.max(1, Math.ceil((row.until_ts - Date.now()) / 60000)),
  };
}

function setCooldown(ip, untilTs, scope, count) {
  stmt.cooldownSet.run(ip, untilTs, scope, count, Date.now());
}

// 2 sessions that each burned their 3 off-topic turns -> 1 hour off.
// If the IP keeps going after that hour is served, it is off for the rest of
// the day. 3 struck sessions in one day do the same thing immediately.
function evaluateCooldown(ip) {
  const current = activeCooldown(ip);
  if (current) return current;

  const struck = offtopicSessionsToday(ip);
  const row = stmt.cooldownGet.get(ip);
  const served = row ? row.count || 0 : 0;

  if (struck >= CFG.offtopicSessionsDay || (served >= 1 && struck >= CFG.offtopicSessionsCooldown)) {
    setCooldown(ip, startOfTomorrow(), 'day', served + 1);
    return activeCooldown(ip);
  }
  if (struck >= CFG.offtopicSessionsCooldown) {
    setCooldown(ip, Date.now() + CFG.cooldownMinutes * 60000, 'hour', served + 1);
    return activeCooldown(ip);
  }
  return null;
}

module.exports = {
  CFG,
  localDay,
  startOfToday,
  apiUsed,
  apiRemaining,
  apiBlocked,
  recordApiCalls,
  reserveApiCall,
  ApiCapError,
  voiceUsedLastHour,
  voiceRemaining,
  voiceBlocked,
  voiceResetMinutes,
  recordVoice,
  sessionsToday,
  sessionCreateBlocked,
  recordSession,
  recordOffTopic,
  offtopicSessionsToday,
  activeCooldown,
  evaluateCooldown,
};
