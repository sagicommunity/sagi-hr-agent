// Vercel Serverless Function — сводная аналитика по найму (для РОПа).
// POST { password }. Защищено DASHBOARD_PASSWORD (тот же пароль, что у /pipeline.html).
// Агрегирует три источника данных:
//   1) hr:candidates       — общий пайплайн кандидатов (все каналы)
//   2) hh:seen_negotiations / hh:replied_negotiations — воронка hh.kz (api/hh_poll.js)
//   3) hr:tg:stat:*        — воронка Telegram-бота найма (api/tg.js), включая переходы по UTM-меткам (Threads/Instagram и т.п.)

import { bossAuth } from './_auth.js';
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const R_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

const CAND_KEY = 'hr:candidates';
const HH_SEEN_KEY = 'hh:seen_negotiations';
const HH_REPLIED_KEY = 'hh:replied_negotiations';
// 2026-08-18, по запросу Sagi «добавь воронку по вакансии, сколько было откликов и конверсия» —
// те же ключи, что в api/hh_poll.js (SEEN/GATE_HANDLED/QUESTIONS_SENT/DECLINED/REPLIED), чтобы
// видеть не только «откликнулся / ответил», а честную многоступенчатую воронку: гейт-вопрос
// (интересен ли формат) -> анкета из 5 вопросов -> приглашение -> обучение -> стажировка.
const HH_GATE_HANDLED_KEY = 'hh:gate_handled';
const HH_QUESTIONS_SENT_KEY = 'hh:questions_sent';
const HH_DECLINED_KEY = 'hh:declined_negotiations';
const TG_SOURCES_KEY = 'hr:tg:stat:sources';
const USERS_SET_KEY = 'hr:users';

// Статусы стажёра/сотрудника — держим в синхроне с HIRE_STATUSES в index.html/api/users.js.
const HIRE_STATUSES = ['Активен', 'Не подходит', 'Не выходит на связь', 'На паузе', 'Уволен', 'Ушёл сам'];

// 2026-08-18, по замечанию Sagi: «Стажировка» ставилась сразу после приглашения, до того как
// человек вообще зарегистрировался и прошёл обучение — не отражало реальность. Теперь путь:
// Ответил (написал в ответ на первое сообщение) -> Приглашён (отправлено приглашение, ждём
// регистрации) -> Обучение (зарегистрировался на hr.sagibonus.com, проходит базовую программу)
// -> Стажировка (закончил все 10 модулей, назначен наставник, реально стажируется).
// 2026-08-18: 'Не подходит' добавлен вслед за тем же списком в api/pipeline.js — иначе кандидаты
// с этой стадией (отказ на гейт-вопросе hh.kz) выпадали из разбивки byStage в общий «Новый».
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
async function redisBatch(cmds) {
  if (!R_URL || !R_TOK) return cmds.map(() => null);
  // ВАЖНО (найдено 2026-08-18, баг с самого добавления воронки): Upstash REST API отдельным
  // маршрутом обслуживает батч из нескольких команд — POST на {R_URL}/pipeline, а не на базовый
  // R_URL (тот принимает ОДНУ команду за раз). Из-за этого все SCARD-счётчики воронки молча
  // возвращали null -> 0 на дешборде, хотя реальные данные в Redis были.
  const r = await fetch(R_URL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + R_TOK, 'content-type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) return cmds.map(() => null);
  const d = await r.json();
  return Array.isArray(d) ? d.map(x => x.result) : cmds.map(() => null);
}

async function loadCandidates() {
  const arr = await redis(['LRANGE', CAND_KEY, 0, 1999]);
  if (!Array.isArray(arr)) return [];
  return arr.map(s => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
}

// 2026-08-20, по запросу Sagi «давай делать какой-то анализ» по стажёрам, которые не проходят
// дальше базовой программы (например, отсеиваются фильтром утренних планёрок) — те же аккаунты
// (hr:user:*), что видны в «Сотрудники и прогресс», со статусом и причиной (setStatus/statusComment
// в api/users.js). Читаем отдельно от hr:candidates — это две разные сущности (кандидат в пайплайне
// найма vs зарегистрированный аккаунт стажёра/менеджера).
async function loadUsers() {
  const logins = await redis(['SMEMBERS', USERS_SET_KEY]);
  if (!Array.isArray(logins) || !logins.length) return [];
  const cmds = logins.map(l => ['GET', 'hr:user:' + l]);
  const raws = await redisBatch(cmds);
  return raws.map(s => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } }).filter(Boolean);
}

function tally(items, keyFn, fallback) {
  const m = new Map();
  for (const it of items) {
    const k = (keyFn(it) || fallback || '—').toString().trim() || (fallback || '—');
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

// Классифицирует источник кандидата в укрупнённую группу канала для верхнеуровневой сводки.
function channelOf(c) {
  const src = (c.source || '').toLowerCase();
  const id = (c.id || '').toLowerCase();
  if (id.startsWith('hh_') || src.includes('hh.kz') || src.includes('hh.ru')) return 'hh.kz';
  if (src.includes('telegram') || src.includes('tg-бот') || src.includes('telegram-бот')) return 'Telegram-бот';
  if (src.includes('ручное') || id.startsWith('manual_')) return 'Ручное добавление';
  if (src.includes('pdf') || src.includes('список')) return 'Пайплайн (вручную РОПом)';
  if (src.includes('форма') || src.includes('apply')) return 'Форма отклика (сайт)';
  return c.source || 'Другое';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body);
    const PASS = process.env.DASHBOARD_PASSWORD || '';
    if (!(await bossAuth(body?.password))) { res.status(403).json({ error: 'Неверный пароль РОПа' }); return; }
    if (!R_URL || !R_TOK) { res.status(500).json({ error: 'Хранилище не подключено' }); return; }

    const candidates = await loadCandidates();
    const now = Date.now();
    const DAY = 86400000;

    // ---- Общий пайплайн ----
    const byStage = STAGES.map(s => ({ key: s, count: candidates.filter(c => (c.stage || 'Новый') === s).length }));
    const byChannel = tally(candidates, channelOf);
    // 2026-08-18, по просьбе Sagi «спрашивай откуда узнали о вакансии, для анализа» — howFound
    // теперь спрашивается во всех каналах (см. поле howFound в hh_poll.js/tg.js/wa.js/apply.js).
    // Отличается от byChannel: канал — это ЧЕРЕЗ ЧТО откликнулся (hh.kz/Telegram-бот/форма),
    // howFound — ГДЕ УВИДЕЛ вакансию (Instagram, рекомендация, hh.kz и т.п.), не всегда совпадают.
    const byHowFound = tally(
      candidates.filter(c => c.howFound),
      c => (c.howFound || '').toString().trim().replace(/^./, ch => ch.toUpperCase()),
      'Не указано'
    );
    const byVacancy = tally(candidates, c => c.vacancy, 'Не указана');
    const byVerdict = tally(candidates, c => c.verdict, 'Без вердикта');
    const scored = candidates.filter(c => typeof c.score === 'number');
    const avgScore = scored.length ? Math.round((scored.reduce((s, c) => s + c.score, 0) / scored.length) * 10) / 10 : null;

    // ---- Общая воронка найма по всем каналам (2026-09-10, запрос Sagi: «сколько было откликов,
    // сколько заполнили, сколько начали обучаться, сколько закончили»). В отличие от hh-воронки
    // выше (она по переписке hh.kz) и от «Воронки по стадиям» (просто счётчики стадий), здесь —
    // последовательность с конверсией на каждом шаге по ВСЕМ источникам сразу.
    //   Ответил/дальше = анкета заполнена (или у записи есть answers), Приглашён = отправлено
    //   приглашение, Обучение = зарегистрировался и проходит программу, Стажировка = закончил все
    //   модули и получил наставника, Трудоустроен = вышел на работу.
    const POST_FORM_STAGES = ['Ответил', 'Приглашён', 'Обучение', 'Стажировка', 'Трудоустроен', 'На связи', 'Квалификация', 'Интервью', 'Оффер'];
    const INVITED_STAGES = ['Приглашён', 'Обучение', 'Стажировка', 'Трудоустроен'];
    const STARTED_STAGES = ['Обучение', 'Стажировка', 'Трудоустроен'];
    const FINISHED_STAGES = ['Стажировка', 'Трудоустроен'];
    const filledAnketa = candidates.filter(c => (Array.isArray(c.answers) && c.answers.length > 0) || POST_FORM_STAGES.includes(c.stage || '')).length;
    const invitedCount = candidates.filter(c => INVITED_STAGES.includes(c.stage || '')).length;
    const startedCount = candidates.filter(c => STARTED_STAGES.includes(c.stage || '')).length;
    const finishedCount = candidates.filter(c => FINISHED_STAGES.includes(c.stage || '')).length;
    const employedCount = candidates.filter(c => (c.stage || '') === 'Трудоустроен').length;
    const declinedCount = candidates.filter(c => ['Отказ', 'Не подходит', 'Ушёл'].includes(c.stage || '')).length;
    // 2026-12-25 (запрос Sagi): шаги воронки кликабельны — отдаём список людей на каждом шаге.
    const last10 = v => String(v || '').replace(/\D/g, '').slice(-10);
    const memOf = c => ({ id: c.id, n: c.name || '—', p: c.phone || c.contact || '', s: c.stage || 'Новый' });
    const inStages = list => candidates.filter(c => list.includes(c.stage || '')).map(memOf);
    const mFilled = candidates.filter(c => (Array.isArray(c.answers) && c.answers.length > 0) || POST_FORM_STAGES.includes(c.stage || '')).map(memOf);
    const hiringRaw = [
      { key: 'Отклики получено', count: candidates.length, members: candidates.map(memOf) },
      { key: 'Заполнили анкету', count: filledAnketa, members: mFilled },
      { key: 'Приглашены на обучение', count: invitedCount, members: inStages(INVITED_STAGES) },
      { key: 'Начали обучение', count: startedCount, members: inStages(STARTED_STAGES) },
      { key: 'Закончили обучение', count: finishedCount, members: inStages(FINISHED_STAGES) },
      { key: 'Трудоустроены', count: employedCount, members: inStages(['Трудоустроен']) },
    ];
    // (шаг «Начали стажировку» добавляется ниже, после загрузки аккаунтов — стажировка в системе
    //  это роль 'manager', которая открывается автоматически после 10 базовых модулей)
    let hiringFunnel = null;
    const hiringFirst = hiringRaw[0].count || 1;

    // ---- hh.kz воронка ----
    const [hhSeen, hhReplied, hhGateHandled, hhGatePassed, hhDeclined] = await redisBatch([
      ['SCARD', HH_SEEN_KEY],
      ['SCARD', HH_REPLIED_KEY],
      ['SCARD', HH_GATE_HANDLED_KEY],
      ['SCARD', HH_QUESTIONS_SENT_KEY],
      ['SCARD', HH_DECLINED_KEY],
    ]);
    const hhTotalSeen = typeof hhSeen === 'number' ? hhSeen : 0;
    const hhTotalReplied = typeof hhReplied === 'number' ? hhReplied : 0;
    const hhTotalGateHandled = typeof hhGateHandled === 'number' ? hhGateHandled : 0;
    const hhTotalGatePassed = typeof hhGatePassed === 'number' ? hhGatePassed : 0;
    const hhTotalDeclined = typeof hhDeclined === 'number' ? hhDeclined : 0;
    const hhCandidates = candidates.filter(c => (c.id || '').startsWith('hh_'));
    const hhByVerdict = tally(hhCandidates.filter(c => c.verdict), c => c.verdict, 'Без вердикта');
    // Полная воронка вакансии: от «получили отклик» до «трудоустроен». Первые 4 шага — это
    // сообщения в переписке на hh.kz (считаются по счётчикам выше, они точнее и не зависят от
    // того, успели ли мы создать карточку кандидата). Дальше — уже стадии карточки кандидата
    // (hr:candidates), т.к. приглашение/обучение/стажировка — это про саму карточку, а не
    // про переписку на hh.kz.
    const hhInvited = hhCandidates.filter(c => ['Приглашён', 'Обучение', 'Стажировка', 'Трудоустроен'].includes(c.stage)).length;
    const hhTrainingStarted = hhCandidates.filter(c => ['Обучение', 'Стажировка', 'Трудоустроен'].includes(c.stage)).length;
    const hhInternship = hhCandidates.filter(c => ['Стажировка', 'Трудоустроен'].includes(c.stage)).length;
    const hhEmployed = hhCandidates.filter(c => c.stage === 'Трудоустроен').length;
    const funnelRaw = [
      { key: 'Откликов получено', count: hhTotalSeen },
      { key: 'Ответили на гейт-вопрос (интересен формат?)', count: hhTotalGateHandled },
      { key: 'Прошли гейт, получили анкету из 5 вопросов', count: hhTotalGatePassed },
      { key: 'Ответили на анкету (оценено ИИ)', count: hhTotalReplied },
      { key: 'Приглашены на обучение', count: hhInvited },
      { key: 'Начали обучение (зарегистрировались)', count: hhTrainingStarted },
      { key: 'Дошли до стажировки', count: hhInternship },
      { key: 'Трудоустроены', count: hhEmployed },
    ];
    const funnelFirst = funnelRaw[0].count || 1;
    const hhFunnel = funnelRaw.map((r, i) => ({
      key: r.key,
      count: r.count,
      fromPrevPct: i === 0 ? null : (funnelRaw[i - 1].count ? Math.round((r.count / funnelRaw[i - 1].count) * 1000) / 10 : 0),
      fromStartPct: Math.round((r.count / funnelFirst) * 1000) / 10,
    }));
    // 2026-08-18, по замечанию Sagi: в воронке не было видно, сколько людей явно отказались
    // (написали, что формат/холодные звонки не подходят) — раньше это число пряталось только
    // текстом в шапке (funnelMeta). Добавляем отдельной строкой в конец таблицы. Не встраиваем
    // её в основную последовательность выше (между «ответили на гейт» и «прошли гейт»), чтобы не
    // ломать расчёт fromPrevPct для шагов после неё — это боковая ветка (отказ), а не следующий
    // шаг воронки.
    hhFunnel.push({
      key: '↳ Не подходит (отказались на гейт-вопросе)',
      count: hhTotalDeclined,
      fromPrevPct: null,
      fromStartPct: Math.round((hhTotalDeclined / funnelFirst) * 1000) / 10,
    });

    // ---- Telegram-бот воронка (со срезом по источнику/UTM — Threads, Instagram и т.п.) ----
    const tgSources = await redis(['SMEMBERS', TG_SOURCES_KEY]);
    const srcList = Array.isArray(tgSources) ? tgSources : [];
    const [tgTotalStarts, tgTotalCompleted] = await redisBatch([
      ['GET', 'hr:tg:stat:starts:total'],
      ['GET', 'hr:tg:stat:completed:total'],
    ]);
    const perSourceCmds = [];
    for (const src of srcList) { perSourceCmds.push(['GET', 'hr:tg:stat:starts:src:' + src], ['GET', 'hr:tg:stat:completed:src:' + src]); }
    const perSourceRes = await redisBatch(perSourceCmds);
    const tgBySource = srcList.map((src, i) => {
      const starts = parseInt(perSourceRes[i * 2], 10) || 0;
      const completed = parseInt(perSourceRes[i * 2 + 1], 10) || 0;
      return { key: src, starts, completed, conversionPct: starts ? Math.round((completed / starts) * 1000) / 10 : 0 };
    }).sort((a, b) => b.starts - a.starts);

    // ---- Отток (2026-08-18, задача Sagi «сократить отток сотрудников») ----
    // employedAt/leftAt/exitReason проставляются в api/pipeline.js при смене стадии на
    // «Трудоустроен»/«Ушёл». Считаем, сколько реально вышедших сотрудников до сих пор работают,
    // сколько ушли, средний срок работы до ухода (в днях) и по каким причинам уходят чаще всего.
    const everEmployed = candidates.filter(c => c.employedAt);
    const leftCandidates = candidates.filter(c => c.stage === 'Ушёл');
    const stillEmployed = candidates.filter(c => c.stage === 'Трудоустроен');
    const tenureDays = leftCandidates
      .filter(c => c.employedAt && c.leftAt && c.leftAt > c.employedAt)
      .map(c => Math.round((c.leftAt - c.employedAt) / DAY));
    const avgTenureDays = tenureDays.length ? Math.round((tenureDays.reduce((s, x) => s + x, 0) / tenureDays.length) * 10) / 10 : null;
    const exitReasons = tally(leftCandidates.filter(c => c.exitReason), c => c.exitReason, 'Без причины');
    const churnRatePct = everEmployed.length ? Math.round((leftCandidates.length / everEmployed.length) * 1000) / 10 : 0;

    // ---- Стажёры: воронка базовой программы и причины отсева (2026-08-20) ----
    // reachedMentor — прошёл все модули и получил наставника (см. hh_poll.js: наставник
    // назначается только когда isComplete===true), берём это как прокси «дошёл до конца базовой
    // программы», не пересчитывая модули заново на сервере.
    const users = await loadUsers();
    // Шаг «Начали стажировку» — аккаунты с ролью 'manager'. В системе это и есть старт стажировки:
    // когда закрыты все 10 базовых модулей, роль trainee автоматически меняется на manager
    // (см. api/users.js, u.promotedAt/autoPromotedAt), открываются 10 продвинутых модулей ADV.
    // Шаг «Получили доступ к CRM (звонят)»: статус РОПа «Доступ к CRM» (Мои кандидаты) у кандидатов и у
    // зарегистрированных сотрудников (хранится в ropStatus). «Вышел» тоже считаем — он прошёл через доступ.
    const CRM_ST = ['Доступ к CRM', 'Вышел'];
    const candByPhone = new Map();
    for (const c of candidates) { const k = last10(c.phone || c.contact); if (k) candByPhone.set(k, c); }
    const crmMap = new Map(), empMap = new Map();
    const addMem = (map, key, m) => { if (!map.has(key)) map.set(key, m); };
    for (const c of candidates) {
      if (CRM_ST.includes(c.ropStatus)) addMem(crmMap, last10(c.phone || c.contact) || c.id, memOf(c));
      if (c.stage === 'Трудоустроен' || c.ropStatus === 'Вышел') addMem(empMap, last10(c.phone || c.contact) || c.id, memOf(c));
    }
    for (const u of users) {
      const k = last10(u.login) || u.login;
      const cc = candByPhone.get(last10(u.login));
      const m = cc ? memOf(cc) : { id: null, n: u.name || u.login, p: u.login, s: 'Сотрудник' };
      if (CRM_ST.includes(u.ropStatus)) addMem(crmMap, k, m);
      if (u.ropStatus === 'Вышел') addMem(empMap, k, m);
    }
    const crmMembers = [...crmMap.values()], empMembers = [...empMap.values()];
    hiringRaw[5] = { key: 'Трудоустроены (вышли на работу)', count: empMembers.length, members: empMembers };
    hiringRaw.splice(5, 0, { key: 'Получили доступ к CRM (звонят)', count: crmMembers.length, members: crmMembers });
    hiringFunnel = hiringRaw.map((r, i) => ({
      key: r.key,
      count: r.count,
      members: r.members || [],
      fromPrevPct: i === 0 ? null : (hiringRaw[i - 1].count ? Math.round((r.count / hiringRaw[i - 1].count) * 1000) / 10 : 0),
      fromStartPct: Math.round((r.count / hiringFirst) * 1000) / 10,
    }));
    // Боковая ветка (не следующий шаг воронки — не ломает fromPrevPct) — сколько всего отвалилось.
    hiringFunnel.push({ key: '↳ Отказ / не подходят / ушли', count: declinedCount, members: inStages(['Отказ', 'Не подходит', 'Ушёл']), fromPrevPct: null, fromStartPct: Math.round((declinedCount / hiringFirst) * 1000) / 10 });
    const trainees = users.filter(u => u.role === 'trainee');
    const traineeByStatus = HIRE_STATUSES.map(s => ({ key: s, count: trainees.filter(t => (t.hireStatus || 'Активен') === s).length })).filter(x => x.count > 0);
    const traineeNotActive = trainees
      .filter(t => (t.hireStatus || 'Активен') !== 'Активен')
      .map(t => ({ name: t.name || t.login, status: t.hireStatus, comment: t.statusComment || '', mentorName: t.mentorName || null, lastSeen: t.lastSeen || null }))
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));

    // ---- Динамика по дням (последние 14 дней, по общему пайплайну) ----
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const dayStart = now - i * DAY;
      const d = new Date(dayStart);
      const label = d.toISOString().slice(5, 10); // MM-DD
      const count = candidates.filter(c => c.ts && (now - c.ts) < (i + 1) * DAY && (now - c.ts) >= i * DAY).length;
      days.push({ label, count });
    }

    res.status(200).json({
      ok: true,
      generatedAt: now,
      candidates: {
        total: candidates.length,
        last7days: candidates.filter(c => c.ts && (now - c.ts) <= 7 * DAY).length,
        last30days: candidates.filter(c => c.ts && (now - c.ts) <= 30 * DAY).length,
        avgScore,
        byStage,
        byChannel,
        byHowFound,
        byVacancy,
        byVerdict,
        daily: days,
      },
      hiringFunnel,
      retention: {
        employedTotal: everEmployed.length,
        stillEmployed: stillEmployed.length,
        left: leftCandidates.length,
        churnRatePct,
        avgTenureDays,
        exitReasons,
      },
      hhkz: {
        totalSeen: hhTotalSeen,
        totalReplied: hhTotalReplied,
        pendingReply: Math.max(0, hhTotalSeen - hhTotalReplied),
        replyRatePct: hhTotalSeen ? Math.round((hhTotalReplied / hhTotalSeen) * 1000) / 10 : 0,
        byVerdict: hhByVerdict,
        totalGateHandled: hhTotalGateHandled,
        totalGatePassed: hhTotalGatePassed,
        totalDeclined: hhTotalDeclined,
        invited: hhInvited,
        trainingStarted: hhTrainingStarted,
        internship: hhInternship,
        employed: hhEmployed,
        funnel: hhFunnel,
      },
      traineeFunnel: {
        total: trainees.length,
        reachedMentor: trainees.filter(t => t.mentorName).length,
        activeCount: trainees.filter(t => (t.hireStatus || 'Активен') === 'Активен').length,
        byStatus: traineeByStatus,
        notActive: traineeNotActive,
      },
      telegram: {
        totalStarts: parseInt(tgTotalStarts, 10) || 0,
        totalCompleted: parseInt(tgTotalCompleted, 10) || 0,
        conversionPct: (parseInt(tgTotalStarts, 10) || 0) ? Math.round(((parseInt(tgTotalCompleted, 10) || 0) / (parseInt(tgTotalStarts, 10) || 1)) * 1000) / 10 : 0,
        bySource: tgBySource,
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Server error' });
  }
}
