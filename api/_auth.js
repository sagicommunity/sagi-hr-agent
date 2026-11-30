// 2026-11-30, Sagi: личные доступы руководителей. Владелец входит с DASHBOARD_PASSWORD (логин admin),
// остальные РОПы — под своим логином и паролем, которые выдаёт владелец. В API везде передаётся поле
// password: это либо пароль владельца, либо токен руководителя вида L.<login>.<secret>.
import crypto from 'crypto';
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const R_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
export async function rds(cmd) {
  if (!R_URL || !R_TOK) return null;
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOK, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  return j.result;
}
export const leaderKey = l => 'hr:leader:' + l;
export async function leaderGet(login) {
  const raw = await rds(['GET', leaderKey(login)]);
  try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}
export async function leaderPut(l) {
  await rds(['SET', leaderKey(l.login), JSON.stringify(l)]);
  await rds(['SADD', 'hr:leaders', l.login]);
}
export const makeSalt = () => crypto.randomBytes(16).toString('hex');
export const makeSecret = () => crypto.randomBytes(24).toString('hex');
export const hashPassword = (salt, pw) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
export function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export async function bossAuth(pw) {
  pw = (pw || '').toString();
  const PASS = process.env.DASHBOARD_PASSWORD || '';
  if (PASS && safeEq(pw, PASS)) return { role: 'owner', name: 'Владелец' };
  if (pw.startsWith('L.')) {
    const p = pw.split('.');
    if (p.length >= 3) {
      const l = await leaderGet(p[1]);
      if (l && !l.disabled && l.secret && safeEq(p.slice(2).join('.'), l.secret)) return { role: 'leader', name: l.name, login: l.login };
    }
  }
  return null;
}
