const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APP_VERSION = '6.0.0';
const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = path.resolve(__dirname);

const FIREBASE_URL = (process.env.FIREBASE_URL || 'https://hafiz4-cb215-default-rtdb.firebaseio.com').replace(/\/+$/, '');
const FIREBASE_AUTH_SECRET = (process.env.FIREBASE_AUTH_SECRET || '').trim();
const DATA_SOURCE_URL = (process.env.DATA_SOURCE_URL || '').replace(/\/+$/, '');
const API_ACCESS_KEY = (process.env.API_ACCESS_KEY || '').trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const TG_TOKEN = (process.env.TG_TOKEN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL_DEFAULT = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const WA_PHONE_ID = (process.env.WA_PHONE_ID || '').trim();
const WA_TOKEN = (process.env.WA_TOKEN || '').trim();

// Allowlist of public static files so server.js, render.yaml, package.json, README.md are NEVER exposed.
const PUBLIC_FILES = new Set([
  'index.html',
  'manifest.json',
  'service-worker.js',
  'icon-192.png',
  'icon-512.png',
  'muadh-logo.png'
]);

const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash'
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8'
};

// Simple in-memory sliding-window rate limiter per IP & bucket
const rateBuckets = new Map();
function isRateLimited(ip, bucket, maxHits, windowMs) {
  const now = Date.now();
  const key = `${bucket}:${ip || 'unknown'}`;
  const list = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (list.length >= maxHits) {
    rateBuckets.set(key, list);
    return true;
  }
  list.push(now);
  rateBuckets.set(key, list);
  if (rateBuckets.size > 5000) {
    for (const [k, arr] of rateBuckets.entries()) {
      if (!arr.length || now - arr[arr.length - 1] > windowMs * 2) rateBuckets.delete(k);
    }
  }
  return false;
}

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function getCorsHeaders(req) {
  const origin = String(req.headers.origin || '').replace(/\/+$/, '');
  const host = String(req.headers.host || '').trim();
  let allowOrigin = '';
  if (origin) {
    const isSameHost = host && (origin === `https://${host}` || origin === `http://${host}`);
    const isAllowed = ALLOWED_ORIGINS.includes(origin);
    if (isSameHost || isAllowed) allowOrigin = origin;
  }
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key, Authorization',
    'Vary': 'Origin'
  };
  if (allowOrigin) h['Access-Control-Allow-Origin'] = allowOrigin;
  return h;
}

function getSecurityHeaders(req) {
  const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https');
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data: https:",
      "connect-src 'self' https://*.firebaseio.com https://*.firebasedatabase.app https://*.workers.dev https://api.telegram.org https://generativelanguage.googleapis.com https://api.github.com",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "object-src 'none'"
    ].join('; ')
  };
  if (isHttps) {
    h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return h;
}

function sendJson(req, res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getSecurityHeaders(req),
    ...getCorsHeaders(req)
  });
  res.end(JSON.stringify(data));
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthorizedApiRequest(req) {
  // If API_ACCESS_KEY is configured, require matching header or Bearer token.
  if (API_ACCESS_KEY) {
    const headerKey = String(req.headers['x-api-key'] || '').trim();
    const authHdr = String(req.headers.authorization || '').trim();
    const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
    const provided = headerKey || bearer;
    if (provided && timingSafeEqualStr(provided, API_ACCESS_KEY)) return { ok: true };
    return { ok: false, status: 401, error: 'مفتاح الوصول إلى API غير صحيح أو مفقود (X-Api-Key)' };
  }
  // Without API_ACCESS_KEY, restrict cross-origin browser calls to same-origin / ALLOWED_ORIGINS.
  const origin = String(req.headers.origin || '').replace(/\/+$/, '');
  const host = String(req.headers.host || '').trim();
  if (origin) {
    const isSameHost = host && (origin === `https://${host}` || origin === `http://${host}`);
    const isAllowed = ALLOWED_ORIGINS.includes(origin);
    if (!isSameHost && !isAllowed) {
      return { ok: false, status: 403, error: 'مصدر الطلب غير مصرح به (Origin blocked)' };
    }
  }
  return { ok: true };
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error('حجم الطلب يتجاوز الحد المسموح به (2MB)'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('صيغة JSON غير صالحة'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function buildDbEndpoint(baseUrl, subPath = '/rafiq_db.json') {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (!clean) return '';
  const url = `${clean}${subPath}`;
  if (FIREBASE_AUTH_SECRET && (clean.includes('firebaseio.com') || clean.includes('firebasedatabase.app'))) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}auth=${encodeURIComponent(FIREBASE_AUTH_SECRET)}`;
  }
  return url;
}

function isLikelyYemeniPhone(val) {
  const clean = String(val || '').replace(/[\s\-()]/g, '');
  return /^(00967|967|\+967|0)?7[01378]\d{7}$/.test(clean);
}

function isValidTelegramChatId(val) {
  // Supports positive user IDs and negative group/supergroup/channel IDs (e.g. -1001234567890)
  return /^-?\d{5,16}$/.test(String(val || '').trim());
}

async function sendTelegramMessage(chatId, text, overrideToken) {
  const tok = (overrideToken || TG_TOKEN || '').replace(/\s+/g, '');
  if (!tok) return { ok: false, error: 'TG_TOKEN غير مضبوط في الخادم' };
  const target = String(chatId || '').trim();
  if (isLikelyYemeniPhone(target)) {
    return {
      ok: false,
      code: 'PHONE_NOT_CHAT_ID',
      error: `رقم الهاتف (${target}) لا يقبل الإرسال الآلي في تليجرام إلا بعد أن يضغط ولي الأمر /start في البوت`
    };
  }
  if (!isValidTelegramChatId(target)) {
    return { ok: false, code: 'INVALID_CHAT_ID', error: 'معرف محادثة تليجرام (chat_id) غير صالح' };
  }
  const params = new URLSearchParams();
  params.set('chat_id', target);
  params.set('text', String(text || '').slice(0, 4096));
  const r = await fetchWithTimeout(`https://api.telegram.org/bot${tok}/sendMessage`, {
    method: 'POST',
    body: params
  }, 15000);
  const body = await r.text();
  if (!r.ok) {
    if (body.includes('chat not found')) {
      return { ok: false, code: 'CHAT_NOT_FOUND', error: 'لم يبدأ ولي الأمر محادثة مع البوت بعد (chat not found)' };
    }
    return { ok: false, error: `Telegram HTTP ${r.status}: ${body.slice(0, 140)}` };
  }
  return { ok: true, result: body };
}

async function sendWhatsAppMessage(phone, text) {
  if (!WA_PHONE_ID || !WA_TOKEN) return { ok: false, error: 'WA_PHONE_ID أو WA_TOKEN غير مضبوط في الخادم' };
  const cleanPhone = String(phone || '').replace(/[^\d]/g, '');
  if (cleanPhone.length < 8 || cleanPhone.length > 16) {
    return { ok: false, error: 'رقم واتساب غير صالح' };
  }
  const r = await fetchWithTimeout(`https://graph.facebook.com/v20.0/${encodeURIComponent(WA_PHONE_ID)}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${WA_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: cleanPhone,
      type: 'text',
      text: { body: String(text || '').slice(0, 4096) }
    })
  }, 15000);
  const body = await r.text();
  if (!r.ok) return { ok: false, error: `WhatsApp HTTP ${r.status}: ${body.slice(0, 140)}` };
  return { ok: true, result: body };
}

function getYemenNowParts() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Aden',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = {};
  fmt.formatToParts(now).forEach((p) => { parts[p.type] = p.value; });
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const hh = parts.hour === '24' ? '00' : parts.hour;
  const timeStr = `${hh}:${parts.minute}`;
  const ym = `${parts.year}-${parts.month}`;
  return { now, dateStr, timeStr, ym };
}

function getPeriodBounds(periodLabel, parts) {
  if (periodLabel === 'يومي') {
    return { start: parts.dateStr, end: parts.dateStr, keyDate: parts.dateStr };
  }
  if (periodLabel === 'شهري') {
    return { start: `${parts.ym}-01`, end: `${parts.ym}-31`, keyDate: parts.ym };
  }
  // Default: أسبوعي (starts Saturday for Yemen/Arab school week)
  const d = new Date(`${parts.dateStr}T12:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToSat = (day + 1) % 7;
  d.setUTCDate(d.getUTCDate() - diffToSat);
  const start = d.toISOString().split('T')[0];
  return { start, end: parts.dateStr, keyDate: start };
}

function getServerPeriodKey(periodLabel, sendTime, bounds) {
  return `${periodLabel}:${bounds.keyDate}@${sendTime}`;
}

function isInPeriod(recordDate, bounds) {
  const d = String(recordDate || '').trim().slice(0, 10);
  if (!d) return false;
  return d >= bounds.start && d <= bounds.end;
}

const schedulerState = {
  isRunning: false,
  lastAttemptKey: '',
  lastRunAt: null,
  lastSentCount: 0,
  lastFailedCount: 0,
  lastError: ''
};

async function fetchDatabaseForScheduler() {
  const sources = [];
  if (DATA_SOURCE_URL) sources.push(DATA_SOURCE_URL);
  if (FIREBASE_URL && !sources.includes(FIREBASE_URL)) sources.push(FIREBASE_URL);

  for (const src of sources) {
    try {
      const url = buildDbEndpoint(src, '/rafiq_db.json');
      const r = await fetchWithTimeout(url, { cache: 'no-store' }, 12000);
      if (!r.ok) continue;
      const db = await r.json();
      if (db && typeof db === 'object' && db.settings) {
        return { db, sourceUrl: src };
      }
    } catch (_) {
      // Try next source
    }
  }
  return { db: null, sourceUrl: '' };
}

async function runScheduledParentReports() {
  if (schedulerState.isRunning) return;
  if (!TG_TOKEN && !(WA_PHONE_ID && WA_TOKEN)) return;
  if (!DATA_SOURCE_URL && !FIREBASE_URL) return;

  schedulerState.isRunning = true;
  try {
    const { db, sourceUrl } = await fetchDatabaseForScheduler();
    if (!db || !db.settings) return;
    const st = db.settings;
    if (!st.whatsappReportsEnabled) return;
    const mode = st.parentSendMode || 'both';
    if (mode !== 'auto' && mode !== 'both') return;

    const sendTime = String(st.whatsappSendTime || '16:00').trim();
    const periodLabel = String(st.whatsappPeriod || 'أسبوعي').trim();
    const parts = getYemenNowParts();
    if (parts.timeStr < sendTime) return;

    const bounds = getPeriodBounds(periodLabel, parts);
    const periodKey = getServerPeriodKey(periodLabel, sendTime, bounds);
    if (st.whatsappLastAutoRun === periodKey || schedulerState.lastAttemptKey === periodKey) return;

    // Prevent infinite retry loops every 60s when recipients fail or none exist
    schedulerState.lastAttemptKey = periodKey;
    schedulerState.lastRunAt = new Date().toISOString();

    const students = Array.isArray(db.students) ? db.students : [];
    const newMems = Array.isArray(db.newMemorization) ? db.newMemorization : [];
    const revSards = Array.isArray(db.reviewSard) ? db.reviewSard : [];
    const atts = Array.isArray(db.attendance) ? db.attendance : [];
    const centersMap = new Map((Array.isArray(db.centers) ? db.centers : []).map((c) => [c.id, c.name]));
    const defaultCh = st.parentChannel || 'whatsapp';

    let sentCount = 0;
    let failedCount = 0;
    for (const stu of students) {
      if (!stu || !stu.id || stu.deleted) continue;
      const ch = stu.parentChannel || defaultCh;
      const target = ch === 'telegram' ? (stu.parentTelegram || stu.parentPhone || '') : (stu.parentPhone || '');
      if (!String(target).trim()) continue;

      // Filter strictly to the active reporting period (daily / weekly / monthly)
      const sNew = newMems.filter((m) => m && !m.deleted && m.studentId === stu.id && isInPeriod(m.date, bounds));
      const sRev = revSards.filter((r) => r && !r.deleted && r.studentId === stu.id && isInPeriod(r.date, bounds));
      const sAtt = atts.filter((a) => a && !a.deleted && a.studentId === stu.id && isInPeriod(a.date, bounds));
      const newPages = Number(sNew.reduce((sum, m) => sum + Number(m.pages || 0), 0).toFixed(2));
      const revPages = Number(sRev.reduce((sum, r) => sum + Number(r.pages || 0), 0).toFixed(2));
      const absCount = sAtt.filter((a) => a.status && a.status !== 'حاضر').length;
      const centerName = stu.centerName || centersMap.get(stu.centerId) || '-';

      const msg = [
        'السلام عليكم ورحمة الله وبركاته',
        `تقرير المتابعة (${periodLabel}: ${bounds.start} إلى ${bounds.end})`,
        `الطالب: ${stu.fullName}`,
        `المركز: ${centerName} | الحلقة: ${stu.circleName || '-'}`,
        `• الحفظ الجديد: ${newPages} صفحة (${sNew.length} جلسة)`,
        `• المراجعة والتثبيت: ${revPages} صفحة (${sRev.length} جلسة)`,
        `• أيام الغياب في الفترة: ${absCount}`,
        `مع تحيات إدارة ${st.appName || 'رفيق الحافظ'}`
      ].join('\n');

      let ok = false;
      try {
        if (ch === 'telegram' && TG_TOKEN && isValidTelegramChatId(target)) {
          const r = await sendTelegramMessage(target, msg);
          ok = !!r.ok;
        } else if (ch === 'whatsapp' && WA_PHONE_ID && WA_TOKEN) {
          const r = await sendWhatsAppMessage(target, msg);
          ok = !!r.ok;
        }
      } catch (_) {
        ok = false;
      }
      if (ok) sentCount++;
      else failedCount++;
    }

    schedulerState.lastSentCount = sentCount;
    schedulerState.lastFailedCount = failedCount;
    schedulerState.lastError = '';

    // Persist completion marker when source supports Firebase PATCH/PUT
    if (sourceUrl && (sourceUrl.includes('firebaseio.com') || sourceUrl.includes('firebasedatabase.app'))) {
      await fetchWithTimeout(buildDbEndpoint(sourceUrl, '/rafiq_db/settings/whatsappLastAutoRun.json'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(periodKey)
      }, 10000).catch(() => {});
    }
    console.log(`[Scheduler] Period ${periodKey}: sent=${sentCount}, failed=${failedCount}`);
  } catch (err) {
    schedulerState.lastError = err && err.message ? err.message : 'Unknown error';
    console.error('[Scheduler Error]', schedulerState.lastError);
  } finally {
    schedulerState.isRunning = false;
  }
}

setInterval(runScheduledParentReports, 60 * 1000);

const server = http.createServer(async (req, res) => {
  const clientIp = getClientIp(req);
  const reqPath = (req.url || '/').split('?')[0];

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...getSecurityHeaders(req),
      ...getCorsHeaders(req)
    });
    return res.end();
  }

  // Health endpoint (public, zero secrets)
  if (req.method === 'GET' && reqPath === '/api/health') {
    return sendJson(req, res, 200, {
      ok: true,
      serverMode: true,
      version: APP_VERSION,
      requiresApiKey: !!API_ACCESS_KEY,
      hasTelegram: !!TG_TOKEN,
      hasGemini: !!GEMINI_API_KEY,
      hasWhatsApp: !!(WA_PHONE_ID && WA_TOKEN),
      hasFirebaseAuth: !!FIREBASE_AUTH_SECRET,
      scheduler: {
        lastRunAt: schedulerState.lastRunAt,
        lastSentCount: schedulerState.lastSentCount,
        lastFailedCount: schedulerState.lastFailedCount
      }
    });
  }

  // Protect all sensitive /api/* endpoints
  if (reqPath.startsWith('/api/')) {
    const auth = isAuthorizedApiRequest(req);
    if (!auth.ok) {
      return sendJson(req, res, auth.status, { ok: false, error: auth.error });
    }
  }

  if ((req.method === 'GET' || req.method === 'POST') && reqPath === '/api/telegram-sync') {
    if (isRateLimited(clientIp, 'tg_sync', 20, 60 * 1000)) {
      return sendJson(req, res, 429, { ok: false, error: 'تم تجاوز حد الطلبات المؤقت، يرجى المحاولة بعد دقيقة' });
    }
    try {
      let body = {};
      if (req.method === 'POST') body = await readJsonBody(req).catch(() => ({}));
      const tok = (TG_TOKEN || (API_ACCESS_KEY ? (body && body.telegramToken) : '') || '').replace(/\s+/g, '');
      if (!tok) return sendJson(req, res, 400, { ok: false, error: 'TG_TOKEN غير مضبوط في متغيرات بيئة الخادم' });
      const meRes = await fetchWithTimeout(`https://api.telegram.org/bot${tok}/getMe`, {}, 10000);
      const meData = await meRes.json().catch(() => ({}));
      const botUsername = (meData && meData.ok && meData.result && meData.result.username) ? meData.result.username : '';
      const upRes = await fetchWithTimeout(`https://api.telegram.org/bot${tok}/getUpdates?limit=100`, {}, 12000);
      const upData = await upRes.json().catch(() => ({}));
      if (!upRes.ok || !upData.ok) {
        return sendJson(req, res, 400, { ok: false, error: (upData && upData.description) || 'تعذر جلب تحديثات البوت' });
      }
      const links = [];
      (upData.result || []).forEach((u) => {
        const msg = u.message || u.edited_message;
        if (!msg || !msg.chat || !msg.chat.id) return;
        const txt = String(msg.text || '').trim();
        const m = txt.match(/\/start\s+([A-Za-z0-9_-]+)/i);
        links.push({
          chatId: String(msg.chat.id),
          username: msg.chat.username ? '@' + msg.chat.username : '',
          fullName: [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ').trim(),
          studentId: m ? m[1].toUpperCase() : '',
          text: txt.slice(0, 120)
        });
      });
      return sendJson(req, res, 200, { ok: true, botUsername, links });
    } catch (e) {
      return sendJson(req, res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && reqPath === '/api/send-report') {
    if (isRateLimited(clientIp, 'send_report', 40, 60 * 1000)) {
      return sendJson(req, res, 429, { ok: false, error: 'تم تجاوز حد الإرسال المؤقت، يرجى الانتظار دقيقة' });
    }
    try {
      const body = await readJsonBody(req);
      const ch = String(body.channel || 'whatsapp').trim();
      const target = String(body.target || body.to || body.phone || '').trim();
      const text = String(body.message || body.text || '').trim();
      if (!target || !text) return sendJson(req, res, 400, { ok: false, error: 'بيانات المستلم أو الرسالة ناقصة' });
      if (ch === 'telegram') {
        const overrideTok = API_ACCESS_KEY ? body.telegramToken : '';
        const r = await sendTelegramMessage(target, text, overrideTok);
        return sendJson(req, res, r.ok ? 200 : 400, r);
      }
      if (ch === 'whatsapp') {
        const r = await sendWhatsAppMessage(target, text);
        return sendJson(req, res, r.ok ? 200 : 400, r);
      }
      return sendJson(req, res, 400, { ok: false, error: 'قناة غير مدعومة للإرسال الخلفي' });
    } catch (e) {
      return sendJson(req, res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && reqPath === '/api/gemini') {
    if (isRateLimited(clientIp, 'gemini', 20, 60 * 1000)) {
      return sendJson(req, res, 429, { ok: false, error: 'تم تجاوز حد طلبات المساعد الذكي مؤقتاً' });
    }
    try {
      const body = await readJsonBody(req);
      const apiKey = (GEMINI_API_KEY || (API_ACCESS_KEY ? body.apiKey : '') || '').trim();
      if (!apiKey) return sendJson(req, res, 400, { ok: false, error: 'لم يتم ضبط GEMINI_API_KEY في الخادم' });
      const requestedModel = String(body.model || '').trim();
      const model = ALLOWED_GEMINI_MODELS.has(requestedModel) ? requestedModel : GEMINI_MODEL_DEFAULT;
      const contents = Array.isArray(body.contents) && body.contents.length
        ? body.contents
        : [{ role: 'user', parts: [{ text: String(body.prompt || '') }] }];
      const tempVal = typeof body.temperature === 'number'
        ? Math.min(2, Math.max(0, body.temperature))
        : 0.6;
      const payload = { contents, generationConfig: { temperature: tempVal } };
      if (body.systemInstruction) {
        payload.systemInstruction = { parts: [{ text: String(body.systemInstruction).slice(0, 4000) }] };
      }
      const gRes = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        },
        30000
      );
      const gData = await gRes.json().catch(() => ({}));
      if (!gRes.ok) {
        return sendJson(req, res, gRes.status, {
          ok: false,
          error: (gData && gData.error && gData.error.message) || `HTTP ${gRes.status}`
        });
      }
      const reply = gData && gData.candidates && gData.candidates[0] && gData.candidates[0].content && gData.candidates[0].content.parts
        ? gData.candidates[0].content.parts.map((p) => p.text || '').join('\n')
        : '';
      return sendJson(req, res, 200, { ok: true, model, reply });
    } catch (e) {
      return sendJson(req, res, 500, { ok: false, error: e.message });
    }
  }

  // Strictly serve only allowlisted public files (block server.js, render.yaml, package.json, README.md, dotfiles)
  const normalizedRel = reqPath === '/' ? 'index.html' : path.posix.normalize(reqPath).replace(/^\/+/, '');
  if (!PUBLIC_FILES.has(normalizedRel)) {
    // Allow SPA HTML fallback only for extensionless navigation routes; reject direct probes of .js/.yaml/.json/.env/.md
    if (path.extname(normalizedRel) || normalizedRel.startsWith('.')) {
      return sendJson(req, res, 404, { ok: false, error: 'Not found' });
    }
  }
  const targetName = PUBLIC_FILES.has(normalizedRel) ? normalizedRel : 'index.html';
  const filePath = path.resolve(ROOT_DIR, targetName);
  if (!filePath.startsWith(ROOT_DIR + path.sep) || !fs.existsSync(filePath)) {
    return sendJson(req, res, 404, { ok: false, error: 'Not found' });
  }

  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    ...getSecurityHeaders(req)
  };
  if (ext === '.html' || targetName === 'service-worker.js') {
    headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
  } else {
    headers['Cache-Control'] = 'public, max-age=86400';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Rafiq Al-Hafiz v${APP_VERSION} secure server listening on port ${PORT}`);
});
