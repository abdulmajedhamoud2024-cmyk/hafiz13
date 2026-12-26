const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = __dirname;
const FIREBASE_URL = (process.env.FIREBASE_URL || 'https://hafiz4-cb215-default-rtdb.firebaseio.com').replace(/\/+$/, '');
const CLOUDFLARE_D1_URL = (process.env.CLOUDFLARE_D1_URL || '').replace(/\/+$/, '');
const API_SECRET_KEY = (process.env.API_SECRET_KEY || '').trim();
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || '*').trim();
const PUBLIC_STATIC_FILES = new Set(['index.html', 'manifest.json', 'service-worker.js', 'icon-192.png', 'icon-512.png', 'muadh-logo.png']);
function getActiveDbBaseUrl() { return CLOUDFLARE_D1_URL || FIREBASE_URL; }
function isApiAuthorized(req) {
  if (!API_SECRET_KEY) return true;
  const auth = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  const xKey = String(req.headers['x-api-key'] || '').trim();
  return (auth && auth === API_SECRET_KEY) || (xKey && xKey === API_SECRET_KEY);
}
const TG_TOKEN = (process.env.TG_TOKEN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const WA_PHONE_ID = (process.env.WA_PHONE_ID || '').trim();
const WA_TOKEN = (process.env.WA_TOKEN || '').trim();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        settled = true;
        try { req.destroy(); } catch (e) {}
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isLikelyYemeniPhone(val) {
  const clean = String(val || '').replace(/[\s\-()]/g, '');
  return /^(00967|967|\+967|0)?7[01378]\d{7}$/.test(clean);
}

async function sendTelegramMessage(chatId, text, overrideToken) {
  const tok = (overrideToken || TG_TOKEN || '').replace(/\s+/g, '');
  if (!tok) return { ok: false, error: 'TG_TOKEN غير مضبوط في الخادم' };
  const target = String(chatId || '').trim();
  if (isLikelyYemeniPhone(target)) {
    return {
      ok: false,
      code: 'PHONE_NOT_CHAT_ID',
      error: 'رقم الهاتف (' + target + ') لا يقبل الإرسال الآلي في تليجرام إلا بعد أن يضغط ولي الأمر /start في البوت'
    };
  }
  const params = new URLSearchParams();
  params.set('chat_id', target);
  params.set('text', String(text || ''));
  const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
    method: 'POST',
    body: params
  });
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
  const r = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(WA_PHONE_ID)}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${WA_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: cleanPhone,
      type: 'text',
      text: { body: String(text || '') }
    })
  });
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

function getServerPeriodKey(periodLabel, sendTime, parts) {
  let key = parts.dateStr;
  if (periodLabel === 'شهري') key = parts.ym;
  else if (periodLabel === 'أسبوعي') {
    const d = new Date(`${parts.dateStr}T12:00:00Z`);
    const day = d.getUTCDay();
    const diff = (day + 1) % 7;
    d.setUTCDate(d.getUTCDate() - diff);
    key = d.toISOString().split('T')[0];
  }
  return `${periodLabel}:${key}@${sendTime}`;
}

let isCronRunning = false;
let lastAttemptedPeriodKey = '';
function filterRecordsByPeriod(list, periodLabel, parts) {
  if (!Array.isArray(list)) return [];
  const todayStr = `${parts.year}-${parts.month}-${parts.day}`;
  if (periodLabel === 'يومي') {
    return list.filter((x) => x && String(x.date || '') === todayStr);
  }
  if (periodLabel === 'شهري') {
    const ym = `${parts.year}-${parts.month}`;
    return list.filter((x) => x && String(x.date || '').startsWith(ym));
  }
  // أسبوعي (آخر 7 أيام)
  const todayMs = Date.parse(todayStr + 'T00:00:00Z');
  return list.filter((x) => {
    if (!x || !x.date) return false;
    const ms = Date.parse(String(x.date).slice(0, 10) + 'T00:00:00Z');
    return !Number.isNaN(ms) && ms >= todayMs - 6 * 86400000 && ms <= todayMs + 86400000;
  });
}
async function runScheduledParentReports() {
  const dbBaseUrl = getActiveDbBaseUrl();
  if (isCronRunning || !dbBaseUrl) return;
  if (!TG_TOKEN && !(WA_PHONE_ID && WA_TOKEN)) return;
  isCronRunning = true;
  try {
    const dbRes = await fetch(`${dbBaseUrl}/rafiq_db.json`, { cache: 'no-store' });
    if (!dbRes.ok) return;
    const db = await dbRes.json();
    if (!db || !db.settings) return;
    const st = db.settings;
    if (!st.whatsappReportsEnabled) return;
    const mode = st.parentSendMode || 'both';
    if (mode !== 'auto' && mode !== 'both') return;

    const sendTime = st.whatsappSendTime || '16:00';
    const periodLabel = st.whatsappPeriod || 'أسبوعي';
    const parts = getYemenNowParts();
    if (parts.timeStr < sendTime) return;

    const periodKey = getServerPeriodKey(periodLabel, sendTime, parts);
    if (st.whatsappLastAutoRun === periodKey || lastAttemptedPeriodKey === periodKey) return;
    lastAttemptedPeriodKey = periodKey;

    const students = Array.isArray(db.students) ? db.students : [];
    const newMems = Array.isArray(db.newMemorization) ? db.newMemorization : [];
    const revSards = Array.isArray(db.reviewSard) ? db.reviewSard : [];
    const atts = Array.isArray(db.attendance) ? db.attendance : [];
    const defaultCh = st.parentChannel || 'whatsapp';

    let sentCount = 0;
    for (const stu of students) {
      if (!stu || !stu.id) continue;
      const ch = stu.parentChannel || defaultCh;
      const target = ch === 'telegram' ? (stu.parentTelegram || stu.parentPhone || '') : (stu.parentPhone || '');
      if (!String(target).trim()) continue;

      const sNew = filterRecordsByPeriod(newMems, periodLabel, parts).filter((m) => m.studentId === stu.id);
      const sRev = filterRecordsByPeriod(revSards, periodLabel, parts).filter((r) => r.studentId === stu.id);
      const sAtt = filterRecordsByPeriod(atts, periodLabel, parts).filter((a) => a.studentId === stu.id);
      const newPages = sNew.reduce((sum, m) => sum + Number(m.pages || 0), 0);
      const revPages = sRev.reduce((sum, r) => sum + Number(r.pages || 0), 0);
      const absCount = sAtt.filter((a) => a.status !== 'حاضر').length;

      const msg = [
        `السلام عليكم ورحمة الله وبركاته`,
        `تقرير المتابعة (${periodLabel}) للطالب: ${stu.fullName}`,
        `المركز: ${stu.centerName || '-'} | الحلقة: ${stu.circleName || '-'}`,
        `• إجمالي الحفظ الجديد: ${newPages} صفحة (${sNew.length} سجل)`,
        `• إجمالي المراجعة: ${revPages} صفحة (${sRev.length} سجل)`,
        `• أيام الغياب: ${absCount}`,
        `مع تحيات إدارة ${st.appName || 'رفيق الحافظ V4'}`
      ].join('\n');

      let ok = false;
      if (ch === 'telegram' && TG_TOKEN && /^-?\d{6,16}$/.test(String(target).trim())) {
        const r = await sendTelegramMessage(target, msg);
        ok = r.ok;
      } else if (ch === 'whatsapp' && WA_PHONE_ID && WA_TOKEN) {
        const r = await sendWhatsAppMessage(target, msg);
        ok = r.ok;
      }
      if (ok) sentCount++;
    }

    await fetch(`${dbBaseUrl}/rafiq_db/settings/whatsappLastAutoRun.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(periodKey)
    }).catch(() => {});
    console.log(`[Scheduler] Completed period ${periodKey}: sent ${sentCount} parent reports`);
  } catch (err) {
    console.error('[Scheduler Error]', err.message);
  } finally {
    isCronRunning = false;
  }
}

setInterval(runScheduledParentReports, 60 * 1000);

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key'
    });
    return res.end();
  }

  const reqPath = (req.url || '/').split('?')[0];

  if ((req.method === 'GET' || req.method === 'POST') && reqPath === '/api/telegram-sync') {
    if (!isApiAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'غير مصرح' });
    try {
      let body = {};
      if (req.method === 'POST') body = await readJsonBody(req).catch(() => ({}));
      const tok = ((body && body.telegramToken) || TG_TOKEN || '').replace(/\s+/g, '');
      if (!tok) return sendJson(res, 400, { ok: false, error: 'TG_TOKEN غير مضبوط في الخادم' });
      const meRes = await fetch(`https://api.telegram.org/bot${tok}/getMe`);
      const meData = await meRes.json().catch(() => ({}));
      const botUsername = (meData && meData.ok && meData.result && meData.result.username) ? meData.result.username : '';
      const upRes = await fetch(`https://api.telegram.org/bot${tok}/getUpdates?limit=100`);
      const upData = await upRes.json().catch(() => ({}));
      if (!upRes.ok || !upData.ok) {
        return sendJson(res, 400, { ok: false, error: (upData && upData.description) || 'تعذر جلب تحديثات البوت' });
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
          text: txt
        });
      });
      return sendJson(res, 200, { ok: true, botUsername, links });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'GET' && reqPath === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      serverMode: true,
      version: '5.40',
      dbSource: CLOUDFLARE_D1_URL ? 'cloudflare-d1' : 'firebase',
      apiAuthRequired: !!API_SECRET_KEY,
      hasTelegram: !!TG_TOKEN,
      hasGemini: !!GEMINI_API_KEY,
      hasWhatsApp: !!(WA_PHONE_ID && WA_TOKEN)
    });
  }

  if (req.method === 'POST' && reqPath === '/api/send-report') {
    if (!isApiAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'غير مصرح' });
    try {
      const body = await readJsonBody(req);
      const ch = body.channel || 'whatsapp';
      const target = body.target || body.to || body.phone || '';
      const text = body.message || body.text || '';
      if (!target || !text) return sendJson(res, 400, { ok: false, error: 'بيانات المستلم أو الرسالة ناقصة' });
      if (ch === 'telegram') {
        const r = await sendTelegramMessage(target, text, body.telegramToken);
        return sendJson(res, r.ok ? 200 : 400, r);
      }
      if (ch === 'whatsapp') {
        const r = await sendWhatsAppMessage(target, text);
        return sendJson(res, r.ok ? 200 : 400, r);
      }
      return sendJson(res, 400, { ok: false, error: 'قناة غير مدعومة للإرسال الخلفي' });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && reqPath === '/api/gemini') {
    if (!isApiAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'غير مصرح' });
    try {
      const body = await readJsonBody(req);
      const apiKey = (GEMINI_API_KEY || body.apiKey || '').trim();
      if (!apiKey) return sendJson(res, 400, { ok: false, error: 'لم يتم ضبط GEMINI_API_KEY في الخادم أو الإعدادات' });
      const model = (!body.model || body.model === 'gemini-2.5-flash') ? 'gemini-3.5-flash-lite' : body.model;
      const contents = Array.isArray(body.contents) && body.contents.length
        ? body.contents
        : [{ role: 'user', parts: [{ text: body.prompt || '' }] }];
      const tempVal = typeof body.temperature === 'number' ? body.temperature : 0.6;
      const payload = { contents, generationConfig: { temperature: tempVal } };
      if (body.systemInstruction) {
        payload.systemInstruction = { parts: [{ text: String(body.systemInstruction) }] };
      }
      const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const gData = await gRes.json();
      if (!gRes.ok) {
        return sendJson(res, gRes.status, { ok: false, error: (gData && gData.error && gData.error.message) || `HTTP ${gRes.status}` });
      }
      const reply = gData && gData.candidates && gData.candidates[0] && gData.candidates[0].content && gData.candidates[0].content.parts
        ? gData.candidates[0].content.parts.map((p) => p.text || '').join('\n')
        : '';
      return sendJson(res, 200, { ok: true, reply });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  const cleanRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const baseName = path.basename(cleanRel);
  const blockedServerFiles = new Set(['server.js', 'package.json', 'package-lock.json', 'render.yaml', 'README.md']);
  if (cleanRel.startsWith('.') || blockedServerFiles.has(baseName) || baseName.endsWith('.py') || baseName.endsWith('.zip')) {
    return sendJson(res, 403, { ok: false, error: 'Access denied' });
  }
  let filePath = path.resolve(ROOT_DIR, cleanRel);
  if (!filePath.startsWith(ROOT_DIR + path.sep) || !PUBLIC_STATIC_FILES.has(cleanRel) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'self';"
  };
  if (ext === '.html' || path.basename(filePath) === 'service-worker.js') {
    headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Rafiq Al-Hafiz v5.40 server listening on port ${PORT} (db=${CLOUDFLARE_D1_URL ? 'cloudflare-d1' : 'firebase'}, apiAuth=${API_SECRET_KEY ? 'on' : 'off'})`);
  if (!API_SECRET_KEY) console.warn('[Security] API_SECRET_KEY is not set; /api/* endpoints are currently unauthenticated.');
});
