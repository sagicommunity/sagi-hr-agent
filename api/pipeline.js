// Vercel Serverless Function — рекрутинг-пайплайн (для РОПа/рекрутера).
// POST { action, password, ... }. Защищено DASHBOARD_PASSWORD. Данные — Redis list hr:candidates.
// actions: 'list' | 'add' | 'stage' | 'delete' | 'hhFunnel'

import { bossAuth } from './_auth.js';
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const R_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const CAND_KEY = 'hr:candidates';
import { HR_WA, waAccountStatus } from './_wa.js';

// До 5 номеров с запасом — сейчас обычно 1-3, WA_GREY_URL (основной), WA_GREY_URL_2, WA_GREY_URL_3
// (резервные). Секрет один общий на все воркеры (WA_GREY_SECRET) — так проще, все под контролем Sagi.
function waGetAccounts() {
  const list = [];
  for (let i = 1; i <= 5; i++) {
    const key = i === 1 ? 'WA_GREY_URL' : ('WA_GREY_URL_' + i);
    const url = (process.env[key] || '').replace(/\/+$/, '');
    if (url) list.push({ id: String(i), url });
  }
  return list;
}
// 2026-08-18, по замечанию Sagi: «Стажировка» ставилась сразу после приглашения, до того как
// человек вообще зарегистрировался и прошёл обучение — не отражало реальность. Теперь путь:
// Ответил (написал в ответ на первое сообщение) -> Приглашён (отправлено приглашение, ждём
// регистрации) -> Обучение (зарегистрировался на hr.sagibonus.com, проходит базовую программу)
// -> Стажировка (закончил все 10 модулей, назначен наставник, реально стажируется).
// 2026-08-18, по запросу Sagi («сократить отток, но сейчас его нечем измерять») — добавлены
// «Трудоустроен» (реальный выход на работу после стажировки) и «Ушёл» (реальный отток, с
// причиной в поле exitReason). До этой правки воронка обрывалась на «Стажировка» и того, что
// происходит с человеком дальше, в системе не было вообще — значит и отток нечем было мерить.
// 2026-08-18, найден и исправлен баг: hh_poll.js при отказе на гейт-вопросе (кандидат прямо
// написал, что формат/холодные звонки не подходят) ставит кандидату stage='Не подходит', но
// этой стадии не было в STAGES — normalize() (см. ниже) молча сбрасывал её на 'Новый' при
// каждом открытии pipeline.html, и при первом же действии (смена стадии/удаление ЛЮБОГО
// кандидата — normalize() прогоняет весь список) это тихо перезаписывалось в хранилище навсегда.
// Из-за этого в pipeline.html не было самого статуса «Не подходит» в выпадающем списке, и в
// воронке на hh.kz этот отказ был не виден нигде, кроме отдельной строки текстом (totalDeclined).
const STAGES = ['Новый', 'Ожидает ответа', 'Ответил', 'Приглашён', 'Обучение', 'Стажировка', 'Трудоустроен', 'На связи', 'Квалификация', 'Интервью', 'Оффер', 'Не подходит', 'Отказ', 'Ушёл', 'Дубль'];

async function redis(cmd) {
  if (!R_URL || !R_TOK) return null;
  const r = await fetch(R_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + R_TOK, 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) return null;
  const d = await r.json();
  return d.result;
}
async function loadAll() {
  const arr = await redis(['LRANGE', CAND_KEY, 0, -1]);
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  // 2026-11-11: если из-за прежних гонок в списке остались дубли одного id — берём первое вхождение
  // (с ним же работает saveOne), иначе в панели руководителя карточки двоились.
  return arr.map(s => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean)
    .filter(x => { if (!x.id) return true; if (seen.has(x.id)) return false; seen.add(x.id); return true; });
}
// 2026-11-11, Sagi: «карточки дублируются, когда ставлю задачу или комментарий». Причина: saveAll
// делал DEL и потом ~700 отдельных LPUSH (несколько секунд), и всё это время hh_poll/apply.js
// добавляли и правили записи (LPUSH/LSET) — записи двоились и терялись. Теперь одиночные правки
// идут через saveOne (один LSET по месту записи, как в hh_poll.js), а полная перезапись — одной
// атомарной транзакцией.
async function saveOne(item) {
  const raw = await redis(['LRANGE', CAND_KEY, 0, -1]);
  if (!Array.isArray(raw)) throw new Error('Хранилище недоступно');
  for (let i = 0; i < raw.length; i++) {
    let o = null; try { o = JSON.parse(raw[i]); } catch (e) {}
    if (o && o.id === item.id) { await redis(['LSET', CAND_KEY, i, JSON.stringify(item)]); return; }
  }
  throw new Error('Кандидат не найден');
}
async function saveAll(items) {
  const cmds = [['DEL', CAND_KEY]];
  if (items.length) cmds.push(['LPUSH', CAND_KEY, ...items.slice().reverse().map(x => JSON.stringify(x))]);
  try {
    const r = await fetch(R_URL.replace(/\/+$/, '') + '/multi-exec', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + R_TOK, 'content-type': 'application/json' },
      body: JSON.stringify(cmds),
    });
    if (r.ok) return;
  } catch (e) {}
  await redis(['DEL', CAND_KEY]);
  for (const x of items.slice().reverse()) await redis(['LPUSH', CAND_KEY, JSON.stringify(x)]);
}

function digits(s) { return String(s || '').replace(/[^\d]/g, ''); }
function extractPhone(...sources) {
  for (const s of sources) {
    const m = String(s || '').match(/(\+?7|8)?[\s\-(]*\d{3}[\s\-)]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}/);
    if (m) { let d = digits(m[0]); if (d.length === 10) d = '7' + d; if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); return d; }
  }
  return '';
}
function waMessage(name) {
  const n = (name || '').trim().split(/\s+/)[0] || '';
  return `Здравствуйте${n ? ', ' + n : ''}! 👋 Меня зовут [ваше имя], я из компании Sagi (платформа лояльности для бизнеса). Мы расширяем отдел продаж и заинтересовались вашим опытом. Можете уделить пару минут — задам 3 коротких вопроса по позиции менеджера по продажам?`;
}
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// 2026-08-19, реферальная программа (по указанию Sagi): $50 сотруднику/стажёру, если приведённый
// им друг проработает от 2 месяцев (employedAt + 60 дней, при условии что не «Ушёл» раньше этого
// срока) ИЛИ сделал продажу в первый месяц — второе условие Sagi отмечает вручную (action
// 'referralSale' ниже), т.к. данных о продажах в HR-системе нет. Статус пересчитывается каждый
// раз в normalize(), поэтому не может «протухнуть» — как только выполняется условие, при
// следующей загрузке pipeline.html статус сам станет «к выплате».
const REFERRAL_TENURE_MS = 60 * 24 * 60 * 60 * 1000;
function computeReferralStatus(c) {
  if (!c.referrerPhone) return null;
  if (c.referralBonusStatus === 'выплачено') return 'выплачено';
  const tenureMs = c.employedAt ? (c.leftAt || Date.now()) - c.employedAt : 0;
  const qualifies = !!c.saleInFirstMonth || tenureMs >= REFERRAL_TENURE_MS;
  return qualifies ? 'к выплате' : 'ожидает';
}
function parseAge(s) {
  const t = String(s || '');
  const m = t.match(/(\d{1,2})\s*(?:лет|год[а]?|г\.?)\b/i) || t.match(/возраст[^\d]{0,8}(\d{1,2})/i);
  if (m) { const a = parseInt(m[1], 10); if (a >= 14 && a <= 70) return a; }
  return null;
}

const SCREEN_SYS = `Ты — HR-скринер компании Sagi (loyalty-платформа для B2B МСБ). Оцениваешь кандидата на менеджера по ХОЛОДНЫМ продажам (хантер): аутрич, звонки, поиск ЛПР, работа с возражениями, закрытие на встречу. Работа: офис в Астане.
КЛЮЧЕВОЙ ФИЛЬТР: кандидат ОБЯЗАН быть готов САМОСТОЯТЕЛЬНО искать ЛПР и делать ХОЛОДНЫЕ звонки/обзвоны. Если видно, что он НЕ хочет/не готов к холодным звонкам и самостоятельному поиску клиентов (только тёплые/входящие лиды, «не люблю звонить», только переписка) — ставь «Отказ» и низкий балл, укажи это в summary.
Верни ТОЛЬКО валидный JSON без markdown:
{"score": <0-10>, "verdict": "Брать на интервью" | "Резерв" | "Отказ", "summary": "<2-3 предложения>", "strengths": ["..."], "flags": ["..."], "age": <возраст числом, если есть в резюме, иначе null>}`;

const SCREEN_SYS_REMOTE = `Ты — HR-скринер компании Sagi (loyalty-платформа для B2B МСБ). Оцениваешь кандидата на менеджера по ХОЛОДНЫМ продажам, работающего ПОЛНОСТЬЮ УДАЛЁННО (хантер): аутрич, звонки, поиск ЛПР, работа с возражениями, закрытие сделки через онлайн-демо (Zoom/видеозвонок), без офиса и личных встреч.
ФИЛЬТР 1: кандидат ОБЯЗАН быть готов САМОСТОЯТЕЛЬНО искать ЛПР и делать ХОЛОДНЫЕ звонки/обзвоны. Если не готов — «Отказ», низкий балл, укажи в summary.
ФИЛЬТР 2: критична самодисциплина без офисного контроля и техническая готовность (интернет, компьютер, тихое место для звонков/видео весь день). Если под вопросом — снижай балл.
Верни ТОЛЬКО валидный JSON без markdown:
{"score": <0-10>, "verdict": "Брать на интервью" | "Резерв" | "Отказ", "summary": "<2-3 предложения>", "strengths": ["..."], "flags": ["..."], "age": <возраст числом, если есть в резюме, иначе null>}`;

const VAC_TITLES = { sales: 'Менеджер по продажам', sales_remote: 'Менеджер по продажам — удалённо' };

async function screen(name, resume, vacancy) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  let out = { score: null, verdict: 'Резерв', summary: '', strengths: [], flags: [], age: null };
  if (!apiKey || !resume) return out;
  const sys = vacancy === 'sales_remote' ? SCREEN_SYS_REMOTE : SCREEN_SYS;
  try {
    const ar = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 700, system: sys, messages: [{ role: 'user', content: `Кандидат: ${name}\n\nРезюме:\n${resume.slice(0, 7000)}` }] }),
    });
    const ad = await ar.json();
    if (ar.ok) {
      const txt = (ad.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      const m = txt.match(/\{[\s\S]*\}/);
      if (m) { const o = JSON.parse(m[0]); out = { score: o.score ?? null, verdict: o.verdict || 'Резерв', summary: o.summary || '', strengths: o.strengths || [], flags: o.flags || [], age: (typeof o.age === 'number' && o.age >= 14 && o.age <= 70) ? o.age : null }; }
    }
  } catch (e) {}
  return out;
}

// 2026-08-18, найден и исправлен попутный баг: normalize() раньше строила объект «с нуля» из
// фиксированного списка полей, без spread — а действия 'stage' и 'delete' прогоняют ЧЕРЕЗ
// normalize() ВЕСЬ список кандидатов перед пересохранением (не только тронутую запись). Значит
// любой клик по смене стадии ЛЮБОГО кандидата на pipeline.html тихо стирал у ВСЕХ кандидатов
// поля, которых нет в этом списке ниже: messageSent, replyText, mentorName/mentorPhone
// (наставник, ФАЗА E в hh_poll.js), а теперь ещё и employedAt/leftAt/exitReason (трекинг
// оттока, см. ниже). Spread в начале сохраняет всё, что не перечислено явно.
// 2026-11-18: журнал смен стадии (для вкладки «Контроль РОПов»). Первая запись init:true — стадия, в
// которой запись уже была к моменту запуска журнала; точное время её наступления неизвестно.
function pushStageLog(rec, newStage) {
  if (rec.stage === newStage) return;
  const log = Array.isArray(rec.stageLog) ? rec.stageLog : [{ s: rec.stage, at: rec.ts || Date.now(), init: true }];
  rec.stageLog = log.concat([{ s: newStage, at: Date.now() }]).slice(-30);
  rec.stageAt = Date.now();
}

function normalize(c) {
  return {
    ...c,
    id: c.id || newId(),
    name: c.name || '—',
    contact: c.contact || '',
    phone: c.phone || extractPhone(c.contact, c.resume),
    source: c.source || '—',
    vacancy: c.vacancy || 'Менеджер по продажам',
    age: (c.age != null && c.age !== '') ? c.age : parseAge(c.resume),
    score: c.score ?? null,
    verdict: c.verdict || 'Резерв',
    summary: c.summary || '',
    answers: Array.isArray(c.answers) ? c.answers : [],
    resume: c.resume || '',
    strengths: c.strengths || [],
    flags: c.flags || [],
    stage: STAGES.includes(c.stage) ? c.stage : 'Новый',
    waMessage: c.waMessage || waMessage(c.name),
    ts: c.ts || Date.now(),
    referrerName: c.referrerName || '',
    referrerPhone: c.referrerPhone || '',
    referralBonusAmount: c.referrerPhone ? (c.referralBonusAmount || 50) : null,
    saleInFirstMonth: !!c.saleInFirstMonth,
    referralBonusStatus: computeReferralStatus(c),
    referralPaidAt: c.referralPaidAt || null,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body);
    const PASS = process.env.DASHBOARD_PASSWORD || '';
    if (!(await bossAuth(body?.password))) { res.status(403).json({ error: 'Неверный пароль РОПа' }); return; }
    if (!R_URL || !R_TOK) { res.status(500).json({ error: 'Хранилище не подключено' }); return; }

    const action = body?.action;

    // 2026-11-16: диагностика хранилища (только чтение, за паролем РОПа): что реально отвечает Redis.
    if (action === 'redis_health') {
      const out = { urlSet: !!R_URL, tokenSet: !!R_TOK, host: (R_URL.match(/^https?:\/\/([^/]+)/) || [])[1] || '' };
      for (const [k, cmd] of [['ping', ['PING']], ['dbsize', ['DBSIZE']], ['candLen', ['LLEN', CAND_KEY]], ['usersCard', ['SCARD', 'hr:users']]]) {
        try {
          const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOK, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
          out[k] = { http: r.status, body: (await r.text()).slice(0, 300) };
        } catch (e) { out[k] = { error: String(e.message || e) }; }
      }
      res.status(200).json({ ok: true, ...out });
      return;
    }

    // ── WhatsApp: прокси к серым воркерам (Sagi, 2026-09-10; несколько номеров — 2026-09-22) ──
    // Панель руководителя не может звать воркеры напрямую (CORS + секрет), поэтому проксируем
    // отсюда. До 2026-09-22 был один номер — теперь их может быть несколько (резерв на случай
    // блокировки, см. _wa.js), поэтому статус/пауза/QR теперь работают по каждому номеру отдельно,
    // а wa_threads собирает переписку со всех номеров в один экран (по просьбе Sagi — «вообще вся
    // переписка должна быть в одном экране»).
    const WA_ACCOUNTS = waGetAccounts();
    const GREY_SECRET = process.env.WA_GREY_SECRET || '';
    async function waWorker(acc, pathname, method, payload) {
      if (!acc) return null;
      try {
        const r = await fetch(acc.url + pathname, {
          method: method || 'GET',
          headers: Object.assign({ 'x-wa-secret': GREY_SECRET }, payload ? { 'content-type': 'application/json' } : {}),
          body: payload ? JSON.stringify(payload) : undefined,
        });
        if (!r.ok) return { httpError: r.status };
        return await r.json();
      } catch (e) { return { httpError: e.message }; }
    }

    if (action === 'wa_status') {
      const accounts = await Promise.all(WA_ACCOUNTS.map(async (acc) => {
        const d = await waAccountStatus(acc);
        return {
          id: acc.id, configured: true,
          connected: !!d.connected,
          number: d.number || '',
          lastError: d.lastError || d.error || (d.httpError ? ('HTTP ' + d.httpError) : ''),
          pending: d.queue ? (d.queue.pending || 0) : 0,
          sentToday: d.queue ? (d.queue.sentToday || 0) : 0,
          sentTotal: d.queue ? (d.queue.sentTotal || 0) : 0,
          stopped: d.queue ? (d.queue.stopped || 0) : 0,
          paused: !!d.paused,
          minIntervalMs: d.minIntervalMs || 120000,
          sendWindow: d.sendWindow || null,
        };
      }));
      res.status(200).json({
        ok: true, accounts, maxAccounts: 5,
        texts: {
          afterForm: HR_WA.afterForm('Имя'),
          notStarted: HR_WA.notStarted('Имя'),
          notFinished: HR_WA.notFinished('Имя', 0, 10),
          returnAfterDeadline: HR_WA.returnAfterDeadline('Имя'),
          coldBase: HR_WA.coldBase('Имя'),
        },
      });
      return;
    }
    if (action === 'wa_pause' || action === 'wa_resume') {
      const targetId = (body?.account || '').toString();
      const targets = targetId ? WA_ACCOUNTS.filter((a) => a.id === targetId) : WA_ACCOUNTS;
      await Promise.all(targets.map((acc) => waWorker(acc, action === 'wa_pause' ? '/pause' : '/resume', 'POST', {})));
      res.status(200).json({ ok: true, paused: action === 'wa_pause' });
      return;
    }
    // 2026-09-16: QR для повторной привязки номера прямо из панели руководителя — раньше
    // это можно было получить только вручную (kubectl port-forward), теперь фронт дергает
    // это действие сам, пока WhatsApp отключён (см. renderWaPane/waFetchQr в index.html).
    // 2026-09-22: теперь по конкретному номеру (body.account, по умолчанию первый).
    // Картинка бинарная (PNG), поэтому не идёт через общий waWorker()-хелпер (он делает .json()) —
    // отдельный fetch с ручным base64.
    if (action === 'wa_qr') {
      const targetId = (body?.account || '1').toString();
      const acc = WA_ACCOUNTS.find((a) => a.id === targetId) || WA_ACCOUNTS[0];
      if (!acc) { res.status(200).json({ ok: true, configured: false, qr: null }); return; }
      try {
        const qr = await fetch(acc.url + '/qr', { headers: { 'x-wa-secret': GREY_SECRET } });
        if (qr.status === 204 || !qr.ok) { res.status(200).json({ ok: true, configured: true, qr: null }); return; }
        const buf = Buffer.from(await qr.arrayBuffer());
        res.status(200).json({ ok: true, configured: true, qr: 'data:image/png;base64,' + buf.toString('base64') });
      } catch (e) {
        res.status(200).json({ ok: true, configured: true, qr: null, error: e.message });
      }
      return;
    }
    // 2026-09-22 (Sagi): «вообще вся переписка должна быть в одном экране» — собираем и
    // исходящие (что отправили), и входящие (ответы кандидатов) со ВСЕХ номеров сразу, склеиваем
    // по номеру кандидата в единый тред (candidate может успеть пообщаться с разными нашими
    // номерами, если один по пути отключался) и подписываем контакт именем из базы, если он там
    // уже есть.
    if (action === 'wa_threads') {
      const results = await Promise.all(WA_ACCOUNTS.map(async (acc) => {
        const r = await waWorker(acc, '/threads?limit=500');
        return { acc, threads: (r && Array.isArray(r.threads)) ? r.threads : [] };
      }));
      const merged = new Map();
      for (const { acc, threads } of results) {
        for (const t of threads) {
          if (!t || !t.contact) continue;
          if (!merged.has(t.contact)) merged.set(t.contact, { contact: t.contact, stopped: false, messages: [] });
          const m = merged.get(t.contact);
          m.stopped = m.stopped || !!t.stopped;
          for (const msg of (t.messages || [])) m.messages.push(Object.assign({}, msg, { account: acc.id }));
        }
      }
      let nameByPhone = {};
      try {
        const cands = (await loadAll()).map(normalize);
        for (const c of cands) if (c.phone) nameByPhone[c.phone] = c.name;
      } catch (e) {}
      // 2026-12-11 (Sagi): «все переписки можно читать, даже если номер заблокируется» — каждый ответ
      // воркеров дописываем в Redis-архив (hr:wa:archive, ключ = телефон). Если номер заблокирован,
      // воркер лежит или сессию сбросили, старые диалоги всё равно читаются отсюда.
      const ARCH = 'hr:wa:archive';
      const keyOf = (m) => (m.dir || '') + '|' + (m.at || '') + '|' + String(m.text || '').slice(0, 80);
      let archive = {};
      try {
        const raw = await redis(['HGETALL', ARCH]);
        if (Array.isArray(raw)) for (let i = 0; i + 1 < raw.length; i += 2) { try { archive[raw[i]] = JSON.parse(raw[i + 1]); } catch (e) {} }
      } catch (e) {}
      const toSave = [];
      for (const t of merged.values()) {
        const old = archive[t.contact];
        const seen = new Set();
        const all = [];
        for (const m of [].concat(old ? old.messages || [] : [], t.messages)) {
          const k = keyOf(m); if (seen.has(k)) continue; seen.add(k); all.push(m);
        }
        all.sort((a, b) => new Date(a.at) - new Date(b.at));
        const trimmed = all.slice(-300);
        const changed = !old || (old.messages || []).length !== trimmed.length || (!!old.stopped !== !!t.stopped && t.stopped);
        t.messages = trimmed; t.stopped = t.stopped || !!(old && old.stopped);
        if (changed) toSave.push(['HSET', ARCH, t.contact, JSON.stringify({ contact: t.contact, stopped: t.stopped, messages: trimmed })]);
        delete archive[t.contact];
      }
      // контакты, которых воркеры уже не отдают (номер заблокирован/сброшен) — берём из архива
      for (const k of Object.keys(archive)) {
        const a = archive[k]; if (!a || !a.contact) continue;
        merged.set(a.contact, { contact: a.contact, stopped: !!a.stopped, messages: a.messages || [], archived: true });
      }
      for (let i = 0; i < toSave.length; i += 50) { await Promise.all(toSave.slice(i, i + 50).map((c) => redis(c))); }
      const threads = [...merged.values()].map((t) => {
        t.messages.sort((a, b) => new Date(a.at) - new Date(b.at));
        t.name = nameByPhone[t.contact] || '';
        t.lastAt = t.messages.length ? t.messages[t.messages.length - 1].at : '';
        return t;
      }).sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));
      res.status(200).json({ ok: true, threads });
      return;
    }

    if (action === 'list') {
      const items = (await loadAll()).map(normalize);
      res.status(200).json({ ok: true, stages: STAGES, items });
      return;
    }

    if (action === 'add') {
      const name = (body?.name || '').toString().slice(0, 80).trim();
      const phoneIn = (body?.phone || '').toString().trim();
      const contact = (body?.contact || '').toString().slice(0, 160).trim() || phoneIn;
      const source = (body?.source || 'ручное добавление').toString().slice(0, 80).trim();
      const resume = (body?.resume || '').toString().slice(0, 8000).trim();
      const vacancyIn = (body?.vacancy === 'sales_remote') ? 'sales_remote' : 'sales';
      const vacTitle = VAC_TITLES[vacancyIn];
      if (!name && !phoneIn && !resume) { res.status(400).json({ error: 'Нужно имя, телефон или резюме' }); return; }
      const ev = await screen(name, resume, vacancyIn);
      const answers = resume ? [{ q: 'Резюме / о себе', a: resume.slice(0, 4000) }] : [];
      const rec = normalize({
        id: newId(), name: name || 'Без имени', contact, phone: phoneIn ? digits(phoneIn) : extractPhone(contact, resume),
        source, vacancy: vacTitle, resume: resume.slice(0, 2000), answers, ...ev, stage: 'Новый', waMessage: waMessage(name), ts: Date.now(),
      });
      await redis(['LPUSH', CAND_KEY, JSON.stringify(rec)]);
      await redis(['LTRIM', CAND_KEY, 0, 1999]);
      res.status(200).json({ ok: true, item: rec });
      return;
    }

    if (action === 'stage') {
      const id = (body?.id || '').toString();
      const stage = (body?.stage || '').toString();
      if (!STAGES.includes(stage)) { res.status(400).json({ error: 'Неизвестная стадия' }); return; }
      const items = (await loadAll()).map(normalize);
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { res.status(404).json({ error: 'Кандидат не найден' }); return; }
      pushStageLog(items[idx], stage);
      items[idx].stage = stage;
      // Фиксируем даты для будущего расчёта оттока: когда реально вышел на работу и когда/почему
      // ушёл. employedAt проставляем только один раз (первый переход в «Трудоустроен»), чтобы
      // случайный клик туда-обратно не сбивал дату реального выхода.
      if (stage === 'Трудоустроен' && !items[idx].employedAt) items[idx].employedAt = Date.now();
      if (stage === 'Ушёл') {
        items[idx].leftAt = Date.now();
        const exitReason = (body?.exitReason || '').toString().slice(0, 500).trim();
        if (exitReason) items[idx].exitReason = exitReason;
      }
      await saveOne(items[idx]);
      res.status(200).json({ ok: true, item: items[idx] });
      return;
    }

    // Реферальная программа — ручные отметки Sagi (см. computeReferralStatus/normalize выше).
    // 'referralSale': кандидат-реферал сделал продажу в первый месяц — второе условие выплаты,
    // это Sagi видит сам в CRM/у наставника, в HR-системе таких данных нет, поэтому только вручную.
    // 'referralPaid': Sagi реально перевёл $50 — фиксируем это здесь только как отметку/памятку,
    // сам перевод делает Sagi, автоматика деньги не переводит.
    if (action === 'referralSale' || action === 'referralPaid') {
      const id = (body?.id || '').toString();
      const items = (await loadAll()).map(normalize);
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { res.status(404).json({ error: 'Кандидат не найден' }); return; }
      if (!items[idx].referrerPhone) { res.status(400).json({ error: 'У этого кандидата не указан реферер' }); return; }
      if (action === 'referralSale') items[idx].saleInFirstMonth = true;
      if (action === 'referralPaid') { items[idx].referralBonusStatus = 'выплачено'; items[idx].referralPaidAt = Date.now(); }
      items[idx] = normalize(items[idx]);
      await saveOne(items[idx]);
      res.status(200).json({ ok: true, item: items[idx] });
      return;
    }

    // Воронка по hh.kz для дешборда (2026-08-17, по запросу Sagi): сколько всего откликов пришло
    // на активную вакансию, скольким отправили первое сообщение, сколько ответили, сколько уже
    // приглашены на стажировку. Сама выборка живёт в hh_poll.js (там уже есть OAuth-токен hh.ru),
    // здесь просто проксируем server-to-server через HH_POLL_SECRET, чтобы секрет не светился в
    // браузере кандидата/рекрутера.
    if (action === 'hhFunnel') {
      try {
        const secret = process.env.HH_POLL_SECRET || '';
        const host = req.headers?.host || 'hr.sagibonus.com';
        const proto = host.includes('localhost') ? 'http' : 'https';
        if (!secret) { res.status(200).json({ ok: false, error: 'HH_POLL_SECRET не настроен' }); return; }
        const r = await fetch(`${proto}://${host}/api/hh_poll?secret=${encodeURIComponent(secret)}&hhFunnelStats=1`);
        const d = await r.json();
        res.status(200).json(d);
      } catch (e) {
        res.status(200).json({ ok: false, error: e.message });
      }
      return;
    }

    // 2026-11-11, Sagi: несколько РОПов обзванивают одну базу — закрепляем кандидата за РОПом
    // (owner) и ведём комментарии (comments: [{text, by, at}]). Поля сохраняются через spread в normalize().
    if (action === 'assign' || action === 'comment' || action === 'delComment') {
      const id = (body?.id || '').toString();
      const items = (await loadAll()).map(normalize);
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { res.status(404).json({ error: 'Кандидат не найден' }); return; }
      const c = items[idx];
      if (action === 'assign') {
        c.owner = (body?.owner || '').toString().trim().slice(0, 60);
        c.ownerAt = c.owner ? Date.now() : null;
      } else if (action === 'comment') {
        const text = (body?.text || '').toString().trim().slice(0, 1000);
        if (!text) { res.status(400).json({ error: 'Пустой комментарий' }); return; }
        c.comments = (Array.isArray(c.comments) ? c.comments : []).concat([{ text, by: (body?.by || '').toString().trim().slice(0, 60), at: Date.now() }]).slice(-100);
      } else {
        const at = Number(body?.at);
        c.comments = (Array.isArray(c.comments) ? c.comments : []).filter(m => m.at !== at);
      }
      await saveOne(c);
      res.status(200).json({ ok: true, item: c });
      return;
    }

    // 2026-11-11, Sagi: задачи по кандидату («перезвонить позже», «напомнить»): tasks: [{tid, text, dueAt, by, done}]
    if (action === 'task' || action === 'taskDone' || action === 'taskDel') {
      const id = (body?.id || '').toString();
      const items = (await loadAll()).map(normalize);
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { res.status(404).json({ error: 'Кандидат не найден' }); return; }
      const c = items[idx];
      const tasks = Array.isArray(c.tasks) ? c.tasks : [];
      if (action === 'task') {
        const dueAt = Number(body?.dueAt);
        if (!dueAt || dueAt < 1e12) { res.status(400).json({ error: 'Укажите дату и время' }); return; }
        const text = ((body?.text || '').toString().trim() || 'Перезвонить').slice(0, 300);
        c.tasks = tasks.concat([{ tid: newId(), text, dueAt, by: (body?.by || '').toString().trim().slice(0, 60), done: false, createdAt: Date.now() }]).slice(-50);
      } else {
        const tid = (body?.tid || '').toString();
        c.tasks = action === 'taskDel'
          ? tasks.filter(t => t.tid !== tid)
          : tasks.map(t => t.tid === tid ? { ...t, done: !t.done, doneAt: t.done ? null : Date.now() } : t);
      }
      await saveOne(c);
      res.status(200).json({ ok: true, item: c });
      return;
    }

    // 2026-11-18, Sagi: «вчера был Сергей, сегодня Сергей и Тимур — новый один». Снимок состояния
    // (человек → стадия, РОП, имя) раз в сутки по Алматы (последний за день перезаписывает), чтобы
    // сравнивать дни по именам. Хэш hr:snaps, поле = дата YYYY-MM-DD, храним 60 дней.
    if (action === 'snapshot' || action === 'snapList' || action === 'snapGet') {
      if (action === 'snapList') {
        const keys = ((await redis(['HKEYS', 'hr:snaps'])) || []).sort();
        res.status(200).json({ ok: true, dates: keys });
        return;
      }
      if (action === 'snapGet') {
        const raw = await redis(['HGET', 'hr:snaps', (body?.date || '').toString().slice(0, 10)]);
        let snap = null; try { snap = raw ? JSON.parse(raw) : null; } catch (e) {}
        res.status(snap ? 200 : 404).json(snap ? { ok: true, ts: snap.ts, people: snap.people } : { error: 'Нет снимка' });
        return;
      }
      const items = (await loadAll()).map(normalize);
      const logins = (await redis(['SMEMBERS', 'hr:users'])) || [];
      let users = [];
      if (logins.length) {
        const vals = (await redis(['MGET', ...logins.map(l => 'hr:user:' + l)])) || [];
        users = vals.map(v => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
      }
      const dig = s => String(s || '').replace(/\D/g, '');
      const byCand = {}, byPhone = {}, used = {}, people = {};
      users.forEach(u => { if (u.candId) byCand[u.candId] = u; const d = dig(u.phone); if (d) byPhone[d] = u; });
      items.forEach(c => {
        const u = byCand[c.id] || byPhone[dig(c.phone)] || null;
        if (u) used[u.login] = 1;
        people[c.id] = [c.stage, (c.owner || (u && u.owner) || ''), String(c.name || '').slice(0, 40)];
      });
      users.forEach(u => { if (!used[u.login]) people['u:' + u.login] = [u.role === 'manager' ? 'Стажировка' : 'Обучение', u.owner || '', String(u.name || '').slice(0, 40)]; });
      const n = Object.keys(people).length;
      if (n < 20) { res.status(200).json({ ok: true, skipped: true }); return; } // хранилище недоступно — не затираем хороший снимок
      const day = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
      await redis(['HSET', 'hr:snaps', day, JSON.stringify({ ts: Date.now(), people })]);
      const keys = ((await redis(['HKEYS', 'hr:snaps'])) || []).sort();
      if (keys.length > 60) await redis(['HDEL', 'hr:snaps', ...keys.slice(0, keys.length - 60)]);
      res.status(200).json({ ok: true, day, n });
      return;
    }

    // 2026-11-18, Sagi: РОПы ведут рабочую таблицу прямо на сайте. Статус РОПа (ropStatus) + причина отказа,
    // журнал ropLog [{s, at, by, reason}]; часть статусов двигает и основную стадию воронки (вперёд, не назад).
    if (action === 'ropStatus' || action === 'ropAdd') {
      const ROP_STATUSES = ['Ждём ответа', 'Изучает материал', 'Обучение', 'Доступ к CRM', 'Стажировка', 'Жду ответ', 'Перестал(а) отвечать', 'Отказ', 'Вышел'];
      const TO_STAGE = { 'Изучает материал': 'Обучение', 'Обучение': 'Обучение', 'Доступ к CRM': 'Стажировка', 'Стажировка': 'Стажировка', 'Вышел': 'Трудоустроен', 'Отказ': 'Отказ' };
      const RANK = { 'Новый': 0, 'Ожидает ответа': 1, 'Ответил': 2, 'Приглашён': 3, 'На связи': 3, 'Квалификация': 3, 'Интервью': 3, 'Оффер': 3, 'Обучение': 4, 'Стажировка': 5, 'Трудоустроен': 6 };
      if (action === 'ropAdd') {
        const name = (body?.name || '').toString().slice(0, 80).trim();
        const phoneIn = (body?.phone || '').toString().trim();
        const owner = (body?.owner || '').toString().trim().slice(0, 60);
        if (!name && !phoneIn) { res.status(400).json({ error: 'Нужно имя или телефон' }); return; }
        const items = (await loadAll()).map(normalize);
        const d = digits(phoneIn);
        if (d && d.length >= 7) {
          const dup = items.find(x => digits(x.phone || '') === d);
          if (dup) { res.status(409).json({ error: 'Уже в базе', dup: { id: dup.id, name: dup.name, owner: dup.owner || '' } }); return; }
        }
        const rec = normalize({ id: newId(), name: name || 'Без имени', contact: phoneIn, phone: d, source: 'добавил РОП', stage: 'Новый', verdict: 'Резерв', ts: Date.now(), owner, ownerAt: owner ? Date.now() : null, answers: [] });
        await redis(['LPUSH', CAND_KEY, JSON.stringify(rec)]);
        await redis(['LTRIM', CAND_KEY, 0, 1999]);
        res.status(200).json({ ok: true, item: rec });
        return;
      }
      const id = (body?.id || '').toString();
      const status = (body?.status || '').toString();
      if (status && !ROP_STATUSES.includes(status)) { res.status(400).json({ error: 'Неизвестный статус' }); return; }
      const items = (await loadAll()).map(normalize);
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { res.status(404).json({ error: 'Кандидат не найден' }); return; }
      const c = items[idx];
      const reason = (body?.reason || '').toString().trim().slice(0, 120);
      const by = (body?.by || '').toString().trim().slice(0, 60);
      c.ropStatus = status; c.ropReason = status === 'Отказ' ? reason : ''; c.ropStatusAt = Date.now();
      if (status) {
        c.ropLog = (Array.isArray(c.ropLog) ? c.ropLog : []).concat([{ s: status, at: Date.now(), by, reason }]).slice(-30);
        const target = TO_STAGE[status];
        if (target) {
          const cur = c.stage;
          if (target === 'Отказ') {
            if (!['Отказ', 'Не подходит', 'Ушёл', 'Трудоустроен'].includes(cur)) { pushStageLog(c, 'Отказ'); c.stage = 'Отказ'; }
          } else if (!(cur in RANK) || RANK[target] > RANK[cur]) {
            pushStageLog(c, target); c.stage = target;
            if (target === 'Трудоустроен' && !c.employedAt) c.employedAt = Date.now();
          }
        }
      }
      await saveOne(c);
      res.status(200).json({ ok: true, item: c });
      return;
    }

    if (action === 'delete') {
      const id = (body?.id || '').toString();
      // 2026-12-25: раньше — полная перезапись списка (load → DEL → LPUSH). Если в этот момент приходила новая анкета,
      // она терялась. Теперь удаляем только записи с этим id (LREM), остальных не трогаем.
      const rawAll = await redis(['LRANGE', CAND_KEY, 0, -1]);
      let removed = 0;
      for (const s of (Array.isArray(rawAll) ? rawAll : [])) {
        let o = null; try { o = JSON.parse(s); } catch (e) {}
        if (o && o.id === id) { await redis(['LREM', CAND_KEY, 0, s]); removed++; }
      }
      res.status(200).json({ ok: true, removed });
      return;
    }

    res.status(400).json({ error: 'Неизвестное действие' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
}
