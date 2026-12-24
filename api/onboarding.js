// Vercel Serverless Function — чек-лист адаптации новичка (сейлз/успех/поддержка).
// 2026-08-24, по указанию Sagi: у сейлзов есть аккаунт на hr.sagibonus.com (api/users.js,
// регистрация + 10 модулей обучения), но success- и support-кандидатов туда НЕ зовут —
// в их приглашениях (inviteTextSuccess/inviteTextSupport, api/apply.js) нет ни слова про
// hr.sagibonus.com/регистрацию, только «свяжемся в WhatsApp» (см. комментарий в apply.js:
// «hr.sagibonus.com для техподдержки НЕТ»). Значит общего логина на все три роли нет и
// пристёгивать чек-лист к api/users.js нельзя — часть новичков туда никогда не попадёт.
// Поэтому чек-лист — отдельная сущность без логина/пароля, привязанная к случайному id в
// ссылке (как reset-ссылка): человек открывает onboarding.html, вводит имя и роль один раз,
// получает свою персональную ссылку (?id=...) и дальше просто открывает её и отмечает пункты.
// POST { action, ... }. Данные — Redis HASH hr:onboarding (field=id, value=JSON записи).
// actions:
//   get   { id }                                   -> { ok, item }  (item=null, если не начат)
//   save  { id, name, role, checked }               -> { ok, item }  (создаёт при первом save)
//   list  { password }  (password = DASHBOARD_PASSWORD) -> { ok, items:[...] } — для Sagi
//
// 2026-09-05, по указанию Sagi: договор ГПХ (изучить + подписать + хранить в личном деле,
// см. contract.html) живёт actions'ами ниже, В ЭТОМ ЖЕ файле — не отдельным api/contract.js,
// потому что на Hobby-плане Vercel лимит 12 serverless functions на деплой и api/ уже был
// заполнен под завязку (см. errorCode exceeded_serverless_functions_per_deployment при
// попытке добавить 13-й файл). Данные договора — отдельный Redis HASH hr:contract, ключ
// (field) — тот же id стажёра, что в hr:onboarding.
//   contract_get   { id }                     -> { ok, item }  (item.signed=false, если не подписан)
//   contract_save  { id, fields }             -> { ok, item }  (подписание необратимо)
//   contract_list  { password } (DASHBOARD_PASSWORD) -> { ok, items:[...] } — для Sagi

import crypto from 'crypto';

import { bossAuth } from './_auth.js';
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const R_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const HKEY = 'hr:onboarding';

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

// Канонический список пунктов чек-листа — ТОЧНО в формулировках, утверждённых Sagi
// (см. задачу от 2026-08-24). Ничего не добавлять и не убирать без нового указания.
// common — применяется ко всем трём ролям, остальные группы — только к своей роли.
// 2026-09-08, по указанию Sagi: убрал из чек-листа пункты common1/common2/common3/common5
// и sales2/sales4/sales5/sales7/sales8/sales9/sales10/sales11 — «в принципе не нужны».
// Не трогаем ключи в api/resources.js (VALID_KEYS) — если там были прикреплены ссылки
// на эти пункты, они просто перестают где-либо отображаться, но не теряются.
const ITEMS = {
  common: [
    ['common6', 'Договор оказания услуг — конфиденциальность, оплата, KPI (изучить)'],
  ],
  sales: [
    ['sales1', 'Доступ к тестовому аккаунту Sagi'],
    ['sales3', 'Обучающие видео-материалы'],
    ['sales6', 'Видео-встречи с клиентами — обязательно ЖИВЫЕ видеозвонки (не просто просмотр видео-примеров). Обязательно посмотреть видео-примеры от Малека, Кати, Павла и Асель — остальные видео от менеджеров по желанию. Как назначать и проводить демо — Zoom / Google Meet'],
  ],
  success: [
    ['success1', 'Доступ к Битрикс24 / CRM с базой текущих клиентов'],
    ['success2', 'Список текущих клиентов со сроками продления (1 / 3 / 6 / 12 мес)'],
    ['success3', 'Материалы по продлению и допродаже (как показать клиенту неиспользуемые функции)'],
    ['success4', 'Доступ и обучение по ИИ-инструментам компании (черновики сообщений, сводки перед звонком)'],
    ['success5', 'WhatsApp Business настроен'],
    ['success6', 'Ссылка на приложение / сайт Sagi для показа клиенту'],
  ],
  support: [
    ['support1', 'Доступ к тестовому аккаунту Sagi'],
    ['support2', 'База знаний по функционалу платформы + FAQ'],
    ['support3', 'Обучающие видео-материалы'],
    ['support4', 'Доступ к Битрикс24 / CRM с обращениями клиентов'],
    ['support5', 'Инструкция по типовым техническим проблемам (вход в аккаунт, начисление/списание бонусов и т.п.)'],
    ['support6', 'Инструкция по проведению интеграций клиентам (в т.ч. кассовые системы: iiko, r-keeper, 1С, МойСклад)'],
    ['support7', 'Доступ и обучение по ИИ-инструментам (диагностика, черновики ответов клиентам)'],
    ['support8', 'Ссылка на приложение / сайт Sagi для тестирования'],
  ],
};
const ROLES = ['sales', 'success', 'support'];
const ROLE_LABEL = { sales: 'Менеджер по продажам', success: 'Работа с текущими клиентами', support: 'Техподдержка' };

// Договор ГПХ (common6) — ТОЛЬКО для менеджеров по продажам (Sagi, 2026-09-05:
// «только менеджер по продажам указываем, остальным договор не нужен»). Для success/support
// пункт из чек-листа убираем совсем, чтобы он не висел и не портил процент.
function itemsForRole(role) {
  const common = role === 'sales' ? ITEMS.common : ITEMS.common.filter(([k]) => k !== CONTRACT_ITEM_KEY);
  return common.concat(ITEMS[role] || []);
}

// 2026-09-05, по указанию Sagi: пункт «Договор ГПХ» нельзя отмечать вручную галочкой —
// как и с процентом в целом, статус должен считаться на сервере (есть подписанный
// договор в hr:contract или нет), а не приходить из чек-бокса в браузере. Actions
// contract_get/contract_save/contract_list (ниже) пишут и читают этот же HASH.
const CONTRACT_ITEM_KEY = 'common6';
const CONTRACT_HKEY = 'hr:contract';
// 2026-12-09, Sagi: договор открывается менеджеру только после того, как администратор его выдал.
const CONTRACT_GRANT_HKEY = 'hr:contract_grant';
async function isContractGranted(id) {
  const raw = await redis(['HGET', CONTRACT_GRANT_HKEY, id]);
  return !!raw;
}
const CONTRACT_VERSION = '2026-12-09';
// Явно НЕ принимаем никаких банковских полей, даже если клиент их пришлёт.
// startdate — первый рабочий день, который стажёр выбирает САМ календарём при подписании
// (Sagi, 2026-09-05): «есть сотрудники, которые говорят — начну в пятницу / в понедельник».
const CONTRACT_ALLOWED_FIELDS = ['fio', 'dob', 'iin', 'addr', 'docnum', 'docdate', 'docauth', 'phone', 'email', 'startdate', 'status', 'ipname', 'ipdoc', 'country', 'bank', 'iik', 'bik', 'swift', 'recipient', 'corr', 'inn', 'kpp'];
async function isContractSigned(id) {
  const raw = await redis(['HGET', CONTRACT_HKEY, id]);
  return !!raw;
}
async function loadContract(id) {
  const raw = await redis(['HGET', CONTRACT_HKEY, id]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function loadAllContracts() {
  const flat = await redis(['HGETALL', CONTRACT_HKEY]);
  if (!Array.isArray(flat)) return [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    try { out.push(JSON.parse(flat[i + 1])); } catch (e) {}
  }
  return out;
}

// 2026-09-08, по прямому указанию Sagi: раньше договор ГПХ можно было подписать сразу после
// начала чек-листа адаптации, вообще не тронув обучение — стажёр мог не пройти ни одного из
// 10 базовых модулей, ни стажировку (10 продвинутых), и всё равно подписать договор. Это
// расходится с фактическим положением дел (стажёр реально не обучен) — Sagi явно попросил
// подписание блокировать, пока не пройдены: базовое обучение (10) → стажировка (10, ADV) →
// ВЕСЬ чек-лист адаптации целиком (2026-09-08, уточнение: «чек-лист полностью сделал, и
// только тогда должна открыться вкладка Договор» — не только пункт про видео-встречи, а
// вообще все пункты чек-листа, кроме самого договора). Работает только для роли sales —
// договор и так только для неё (см. комментарий выше, 2026-09-05).
// BASIC_IDS/ADV_IDS — ТЕ ЖЕ id, что в lessons.js (window.LESSONS.basic/adv) и в api/users.js
// (BASIC_IDS там же) — дублируется умышленно, lessons.js не импортируется в serverless-функции.
// При изменении состава курса поправить здесь, в api/users.js и в lessons.js одновременно.
const BASIC_IDS = ['intro', 'problem', 'bonuses', 'communication', 'crm', 'app', 'call-script', 'meeting-script', 'cases', 'final'];
const ADV_IDS = ['product-competitive', 'product-features', 'objections-hard', 'objections-followup', 'b2b-prospecting', 'b2b-pipeline', 'b2b-closing', 'cases-wins', 'cases-mistakes', 'emotional-triggers'];
const uKey = login => 'hr:user:' + login;
async function loadTrainingUser(id) {
  const raw = await redis(['GET', uKey(id)]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
// checked — уже свежий объект checked чек-листа (с учётом common6, см. вызовы ниже).
// role нужна, чтобы посчитать «весь чек-лист» именно для этой роли (у sales/success/support
// разный состав пунктов) — не считаем сам common6 (договор), это отдельное условие.
function trainingGateStatus(user, checked, role) {
  const prog = (user && user.progress) || {};
  const basicDone = BASIC_IDS.every(mid => prog[mid] === true);
  const internshipOpen = !!(user && user.role === 'manager');
  const advDone = ADV_IDS.every(mid => prog[mid] === true);
  const checklistItems = itemsForRole(role || 'sales').filter(([k]) => k !== CONTRACT_ITEM_KEY);
  const checklistMissingItems = checklistItems.filter(([k]) => !(checked && checked[k] === true));
  const checklistDone = checklistMissingItems.length === 0;
  const missing = [];
  if (!basicDone) missing.push('пройти базовое обучение (10 модулей)');
  if (basicDone && (!internshipOpen || !advDone)) missing.push('пройти стажировку (10 продвинутых модулей)');
  if (!checklistDone) missing.push('полностью закончить чек-лист адаптации (отмечено ' + (checklistItems.length - checklistMissingItems.length) + ' из ' + checklistItems.length + ' пунктов)');
  return { ok: basicDone && internshipOpen && advDone && checklistDone, basicDone, internshipOpen, advDone, checklistDone, missing };
}

// ── Мост в CRM (crm.sagibonus.com): единый вход + личное дело (Sagi, 2026-09-05, п.5) ──
// Общий секрет SSO_SHARED_SECRET (тот же, что в CRM). Без него мост тихо выключен.
const SSO_SECRET = (process.env.SSO_SHARED_SECRET || '').trim();
const CRM_BASE = (process.env.CRM_BASE || 'https://crm.sagibonus.com').replace(/\/+$/, '');
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ssoHmac = (data) => b64u(crypto.createHmac('sha256', SSO_SECRET).update(data).digest());
// URL перехода стажёра в CRM тем же ID (login = id стажёра в hr:onboarding).
function crmSsoUrl(login, name, role) {
  const payload = { login, name: name || '', role: role || '', ts: Date.now() };
  const p = b64u(JSON.stringify(payload));
  return CRM_BASE + '/api/sso/hr?token=' + encodeURIComponent(p + '.' + ssoHmac(p));
}
// Отправить подписанный договор (личное дело) в CRM, чтобы Sagi видел его в crm.sagibonus.com.
// Не блокирует подписание, если CRM недоступна.
async function pushPersonalFileToCrm(item, name) {
  if (!SSO_SECRET) return;
  try {
    const login = item.id;
    const signedAtISO = new Date(item.signedAt || Date.now()).toISOString();
    const body = {
      login, name: name || (item.fields && item.fields.fio) || '', role: item.role || '',
      signedAt: signedAtISO, contractVersion: item.contractVersion || '', fields: item.fields || {},
    };
    await fetch(CRM_BASE + '/api/personal-file/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sso-sign': ssoHmac(login + '|' + signedAtISO) },
      body: JSON.stringify(body),
    });
  } catch (e) { /* CRM недоступна — не мешаем подписанию */ }
}

// Уведомление в Telegram (2026-08-24, по указанию Sagi: «как с откликами», но НЕ по каждой
// галочке — иначе спам). Шлём только на два перехода: чек-лист начат (первый save по этому id)
// и чек-лист закрыт на 100% (впервые). Флаги notifiedStarted/notifiedDone в самой записи не
// дают продублировать уведомление при повторных save (галочку сняли/поставили обратно и т.п.).
async function notifyTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const chat = process.env.TELEGRAM_CHAT_ID || '';
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    });
  } catch (e) {}
}

function computeProgress(role, checked) {
  // Договор ГПХ — отдельный необязательный юридический шаг, не часть процента
  // обучения. Его статус хранится отдельно в hr:contract.
  const items = itemsForRole(role).filter(([key]) => key !== CONTRACT_ITEM_KEY);
  const total = items.length;
  let done = 0;
  for (const [key] of items) if (checked && checked[key] === true) done++;
  return { done, total };
}

function withProgress(rec) {
  if (!rec) return rec;
  const { done, total } = computeProgress(rec.role, rec.checked);
  return { ...rec, done, total, percent: total ? Math.round((done / total) * 100) : 0 };
}

async function loadRecord(id) {
  const raw = await redis(['HGET', HKEY, id]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function loadAll() {
  const flat = await redis(['HGETALL', HKEY]); // [field, value, field, value, ...]
  if (!Array.isArray(flat)) return [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    try { out.push(JSON.parse(flat[i + 1])); } catch (e) {}
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body);
    if (!R_URL || !R_TOK) { res.status(500).json({ error: 'Хранилище не подключено' }); return; }

    const action = body?.action;

    if (action === 'get') {
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }
      const rec = await loadRecord(id);
      if (rec) {
        rec.checked = rec.checked || {};
        rec.checked[CONTRACT_ITEM_KEY] = await isContractSigned(id);
      }
      const item = withProgress(rec);
      if (item && item.role === 'sales') {
        const trainingUser = await loadTrainingUser(id);
        item.trainingGate = trainingGateStatus(trainingUser, item.checked, item.role);
      }
      res.status(200).json({ ok: true, item });
      return;
    }

    if (action === 'save') {
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }
      let rec = await loadRecord(id);
      const isNew = !rec;
      const name = (body?.name || '').toString().slice(0, 120).trim();
      const roleIn = (body?.role || '').toString().trim();
      const role = ROLES.includes(roleIn) ? roleIn : (rec?.role || '');
      if (!role) { res.status(400).json({ error: 'Нужна роль (sales/success/support)' }); return; }
      if (isNew && !name) { res.status(400).json({ error: 'Нужно имя' }); return; }

      const checkedIn = (body?.checked && typeof body.checked === 'object') ? body.checked : {};
      const validKeys = new Set(itemsForRole(role).map(x => x[0]));
      validKeys.delete(CONTRACT_ITEM_KEY); // считается сервером, из чек-бокса игнорируем
      const checked = {};
      for (const k of Object.keys(checkedIn)) if (validKeys.has(k) && checkedIn[k] === true) checked[k] = true;
      checked[CONTRACT_ITEM_KEY] = await isContractSigned(id);

      const now = Date.now();
      const prevDone = rec ? computeProgress(rec.role, rec.checked).done : 0;
      const prevTotal = rec ? computeProgress(rec.role, rec.checked).total : 0;
      const wasComplete = rec ? (prevTotal > 0 && prevDone >= prevTotal) : false;

      rec = {
        id,
        name: name || rec?.name || '',
        role,
        checked,
        startedAt: rec?.startedAt || now,
        updatedAt: now,
        notifiedStarted: !!rec?.notifiedStarted,
        notifiedDone: !!rec?.notifiedDone,
      };

      const { done, total } = computeProgress(role, checked);
      const nowComplete = total > 0 && done >= total;

      await redis(['HSET', HKEY, id, JSON.stringify(rec)]);

      // Уведомления — best-effort, не блокируют ответ.
      if (isNew && !rec.notifiedStarted) {
        rec.notifiedStarted = true;
        await redis(['HSET', HKEY, id, JSON.stringify(rec)]);
        notifyTelegram(
          `🆕 Новичок начал чек-лист адаптации — Sagi\n\n` +
          `👤 ${rec.name || '—'}\n` +
          `🧩 Роль: ${ROLE_LABEL[role] || role}\n\n` +
          `Статус: https://hr.sagibonus.com/onboarding-status.html`
        );
      }
      if (nowComplete && !wasComplete && !rec.notifiedDone) {
        rec.notifiedDone = true;
        await redis(['HSET', HKEY, id, JSON.stringify(rec)]);
        notifyTelegram(
          `✅ Чек-лист адаптации закрыт на 100% — Sagi\n\n` +
          `👤 ${rec.name || '—'}\n` +
          `🧩 Роль: ${ROLE_LABEL[role] || role}\n` +
          `Готов(а) к работе.\n\n` +
          `Статус: https://hr.sagibonus.com/onboarding-status.html`
        );
      }

      const savedItem = withProgress(rec);
      if (savedItem && savedItem.role === 'sales') {
        const trainingUser = await loadTrainingUser(id);
        savedItem.trainingGate = trainingGateStatus(trainingUser, savedItem.checked, savedItem.role);
      }
      res.status(200).json({ ok: true, item: savedItem });
      return;
    }

    if (action === 'list') {
      const PASS = process.env.DASHBOARD_PASSWORD || '';
      if (!(await bossAuth(body?.password))) { res.status(403).json({ error: 'Неверный пароль' }); return; }
      const loaded = await loadAll();
      // Статус договора всегда свежий (из hr:contract), а не из последнего сохранённого
      // чек-листа — стажёр мог подписать договор и не заходить в onboarding.html после этого.
      await Promise.all(loaded.map(async (rec) => {
        rec.checked = rec.checked || {};
        rec.checked[CONTRACT_ITEM_KEY] = await isContractSigned(rec.id);
      }));
      const all = loaded.map(withProgress);
      all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      // Отдаём и сами группы пунктов (по ролям) — чтобы onboarding-status.html не дублировал
      // формулировки вручную и не разъезжался с api/onboarding.js при будущих правках списка.
      const itemsByRole = {};
      for (const r of ROLES) itemsByRole[r] = itemsForRole(r);
      res.status(200).json({ ok: true, items: all, itemsByRole, roleLabels: ROLE_LABEL });
      return;
    }

    // --- Договор ГПХ (contract.html) — см. комментарий в шапке файла ---

    if (action === 'contract_get') {
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }
      const existing = await loadContract(id);
      if (existing) { res.status(200).json({ ok: true, item: { ...existing, signed: true, granted: true } }); return; }
      const granted = await isContractGranted(id);
      const onboarding = await loadRecord(id);
      const trainingUser = onboarding ? null : await loadTrainingUser(id);
      const owner = onboarding || (trainingUser ? { role: 'sales', name: trainingUser.name || '' } : null);
      res.status(200).json({
        ok: true,
        item: { id, signed: false, granted, role: owner?.role || '', name: owner?.name || '', trainingGate: null },
      });
      return;
    }

    if (action === 'contract_save') {
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }

      // Подписание необратимо: если уже подписан — просто возвращаем существующую запись.
      const already = await loadContract(id);
      if (already) { res.status(200).json({ ok: true, item: { ...already, signed: true } }); return; }
      if (!(await isContractGranted(id))) { res.status(403).json({ error: 'Договор ещё не выдан администратором' }); return; }

      const onboarding = await loadRecord(id);
      const trainingUser = onboarding ? null : await loadTrainingUser(id);
      if (!onboarding && !trainingUser) { res.status(400).json({ error: 'Не найден аккаунт стажёра' }); return; }

      const fieldsIn = (body?.fields && typeof body.fields === 'object') ? body.fields : {};
      const fields = {};
      for (const k of CONTRACT_ALLOWED_FIELDS) {
        const v = (fieldsIn[k] || '').toString().slice(0, 2000).trim();
        if (v) fields[k] = v;
      }
      if (!fields.fio || !fields.iin || !fields.addr || !fields.phone) {
        res.status(400).json({ error: 'Заполните хотя бы ФИО, ИИН, адрес и телефон' }); return;
      }
      if (!/^\d{12}$/.test(fields.iin)) {
        res.status(400).json({ error: 'ИИН должен состоять из 12 цифр' }); return;
      }
      if (!fields.startdate || !/^\d{4}-\d{2}-\d{2}$/.test(fields.startdate)) {
        res.status(400).json({ error: 'Укажите дату первого рабочего дня' }); return;
      }
      if (!fields.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fields.email)) {
        res.status(400).json({ error: 'Укажите корректный email' }); return;
      }
      if (fields.status !== 'selfemployed' && fields.status !== 'ip') {
        res.status(400).json({ error: 'Выберите статус: самозанятый или ИП' }); return;
      }
      if (fields.status === 'ip' && (!fields.ipname || !fields.ipdoc)) {
        res.status(400).json({ error: 'Для ИП укажите наименование и данные свидетельства' }); return;
      }
      // 2026-12-25: исполнители из разных стран — счёт (IBAN/ИИК) или номер карты в свободной форме.
      fields.iik = String(fields.iik || '').trim();
      if (!fields.country || !fields.bank || fields.iik.replace(/[\s-]/g, '').length < 8) {
        res.status(400).json({ error: 'Укажите страну, банк и реквизиты для выплаты (счёт или номер карты)' }); return;
      }

      // Доказательства акцепта (Sagi, 2026-09-05): логин/пароль создаёт компания, поэтому
      // фиксируем, КТО и ОТКУДА принял оферту — дата/время, IP и устройство/браузер.
      const ua = (body?.ua || req.headers['user-agent'] || '').toString().slice(0, 400);
      const ip = ((req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim())
        || (req.headers['x-real-ip'] || '').toString() || '';
      const item = {
        id,
        role: onboarding?.role || 'sales',
        fields,
        contractVersion: CONTRACT_VERSION,
        signedAt: Date.now(),
        accept: { at: Date.now(), ip, ua },
      };
      await redis(['HSET', CONTRACT_HKEY, id, JSON.stringify(item)]);

      // Личное дело → CRM (чтобы Sagi видел подписанный договор в crm.sagibonus.com).
      await pushPersonalFileToCrm(item, onboarding?.name || trainingUser?.name || '');

      notifyTelegram(
        `📄 Договор оказания услуг подписан — Sagi\n\n` +
        `🏷️ Статус: ${fields.status === 'ip' ? 'ИП' : 'самозанятый'}\n` +
        `👤 ${fields.fio}\n` +
        `🧩 Роль: ${ROLE_LABEL[item.role] || item.role || '—'}\n` +
        `📞 ${fields.phone}\n` +
        `🗓 Первый рабочий день: ${fields.startdate || '—'} (с 09:00)\n\n` +
        `Подтвердить приём: https://crm.sagibonus.com/lichnoe-delo.html`
      );

      res.status(200).json({ ok: true, item: { ...item, signed: true } });
      return;
    }

    // Выдать (или отозвать) договор — только руководитель/владелец (bossAuth).
    if (action === 'contract_grant') {
      const boss = await bossAuth(body?.password);
      if (!boss) { res.status(403).json({ error: 'Неверный пароль' }); return; }
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }
      if (body?.revoke) {
        await redis(['HDEL', CONTRACT_GRANT_HKEY, id]);
        res.status(200).json({ ok: true, granted: false }); return;
      }
      await redis(['HSET', CONTRACT_GRANT_HKEY, id, JSON.stringify({ at: Date.now(), by: boss.name || '' })]);
      res.status(200).json({ ok: true, granted: true }); return;
    }

    if (action === 'contract_list') {
      const PASS = process.env.DASHBOARD_PASSWORD || '';
      if (!(await bossAuth(body?.password))) { res.status(403).json({ error: 'Неверный пароль' }); return; }
      const all = await loadAllContracts();
      all.sort((a, b) => (b.signedAt || 0) - (a.signedAt || 0));
      res.status(200).json({ ok: true, items: all, roleLabels: ROLE_LABEL });
      return;
    }

    // ── Реестр стажёров для CRM (стыковка HR ↔ CRM), Sagi 2026-09-05 ─────────────
    // Кто уже есть в HR и подписан ли у него договор. Нужен админке CRM, чтобы связать
    // уже заведённые вручную учётки (manager1 = Иван и т.п.) с их профилем в HR.
    // Авторизация — тот же общий секрет SSO_SHARED_SECRET (не пароль руководителя),
    // потому что запрос идёт сервер-сервер из CRM, а не из браузера.
    if (action === 'roster') {
      if (!SSO_SECRET) { res.status(503).json({ error: 'Мост не настроен (нет SSO_SHARED_SECRET)' }); return; }
      const ts = Number(body?.ts) || 0;
      const sig = (req.headers['x-sso-sign'] || '').toString();
      const expect = ssoHmac('roster|' + ts);
      if (!ts || Math.abs(Date.now() - ts) > 300000 || sig !== expect) {
        res.status(401).json({ error: 'Подпись не совпала' }); return;
      }
      const all = await loadAll();
      const contracts = await loadAllContracts();
      const byId = new Map(contracts.map((c) => [c.id, c]));
      const items = all.map((r) => {
        const c = byId.get(r.id);
        const f = (c && c.fields) || {};
        return {
          login: r.id, name: r.name || '', role: r.role || '', phone: r.phone || '',
          createdAt: r.createdAt || null, updatedAt: r.updatedAt || null,
          signed: !!c, signedAt: (c && c.signedAt) || null,
          fio: f.fio || '', iin: f.iin || '', contractPhone: f.phone || '', email: f.email || '',
          startDate: f.startdate || '',
        };
      });
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      res.status(200).json({ ok: true, items });
      return;
    }

    // ── Удаление тестовых/ошибочных профилей (Sagi, 2026-09-05) ─────────────────
    // Раньше удалить запись из чек-листа было нечем, и тестовые профили копились в
    // списке. Подпись — тот же общий секрет (сервер-сервер), плюс явный список id:
    // случайно «почистить всё» нельзя, удаляется ровно то, что передали.
    if (action === 'purge') {
      if (!SSO_SECRET) { res.status(503).json({ error: 'Мост не настроен' }); return; }
      const ts = Number(body?.ts) || 0;
      const ids = Array.isArray(body?.ids) ? body.ids.map((x) => String(x).trim()).filter(Boolean).slice(0, 50) : [];
      const sig = (req.headers['x-sso-sign'] || '').toString();
      if (!ids.length) { res.status(400).json({ error: 'Нет ids' }); return; }
      const expect = ssoHmac('purge|' + ts + '|' + ids.join(','));
      if (!ts || Math.abs(Date.now() - ts) > 300000 || sig !== expect) {
        res.status(401).json({ error: 'Подпись не совпала' }); return;
      }
      const deleted = [];
      for (const id of ids) {
        const had = await loadRecord(id);
        await redis(['HDEL', HKEY, id]);
        await redis(['HDEL', CONTRACT_HKEY, id]);
        deleted.push({ id, name: (had && had.name) || '', existed: !!had });
      }
      res.status(200).json({ ok: true, deleted });
      return;
    }

    // Единый вход: выдаём URL перехода стажёра в CRM тем же ID (login = id).
    // Разрешаем только после подписания договора — так в CRM попадают реальные,
    // оформленные стажёры (в CRM учётка создаётся сама при первом переходе, active=0).
    if (action === 'sso_crm') {
      const id = (body?.id || '').toString().trim();
      if (!id) { res.status(400).json({ error: 'Нет id' }); return; }
      if (!SSO_SECRET) { res.status(503).json({ error: 'Единый вход не настроен (нет SSO_SHARED_SECRET)' }); return; }
      const rec = await loadRecord(id);
      const trainingUser = rec ? null : await loadTrainingUser(id);
      const owner = rec || (trainingUser ? { name: trainingUser.name || '', role: 'sales' } : null);
      if (!owner) { res.status(400).json({ error: 'Не найден профиль стажёра' }); return; }
      const signed = await isContractSigned(id);
      if (!signed) { res.status(403).json({ error: 'Сначала изучите и подпишите договор' }); return; }
      res.status(200).json({ ok: true, url: crmSsoUrl(id, owner.name || '', owner.role || 'sales') });
      return;
    }

    res.status(400).json({ error: 'Неизвестное действие' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
}
