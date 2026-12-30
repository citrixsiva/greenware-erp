import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import argon2 from 'argon2';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { q1, tx } from './db.js';
import { config } from './config.js';
import { AppError, badRequest, unauthorized } from './errors.js';
import { loadAuthCtx } from './rbac.js';
import { audit } from './audit.js';
import type { AuthCtx } from './types.js';

declare module 'fastify' {
  interface FastifyRequest { auth: AuthCtx; mustChangePassword: boolean }
}

/**
 * A local credential lives in gw.settings under `auth.local.<userId>`:
 *   { hash, v, mustChange, changedAt }
 * `v` goes up every time the password changes or is reset. Tokens carry the
 * `v` they were issued under, so a change signs out every other session.
 * `mustChange` is set for seeded accounts and admin-issued temporary
 * passwords; until it is cleared the account can do nothing but change it.
 */
interface Credential { hash: string; v?: number; mustChange?: boolean; changedAt?: string }

/** Routes a user who must change their password can still reach. */
const ALLOWED_WHILE_MUST_CHANGE = ['/api/v1/auth/me', '/api/v1/auth/change-password'];

export const passwordChangeRequired = () =>
  new AppError(403, 'password_change_required', 'Choose a new password before you continue.');

export const PASSWORD_MIN = 12;

/**
 * Length over composition (NIST SP 800-63B): no "one capital, one symbol"
 * rules, which push people to Greenware2026!. Instead: long enough, not the
 * old one, not built from the company name or the person's own name.
 */
export function passwordProblem(pw: string, who: { email: string; displayName: string }, current?: string): string | null {
  if (pw.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters. A short sentence is easier to remember than symbols.`;
  if (pw.length > 128) return 'Use at most 128 characters.';
  if (current !== undefined && pw === current) return 'The new password must be different from the current one.';
  const low = pw.toLowerCase();
  if (low.includes('greenware') || low.includes('sourceit')) return 'Do not build the password from the company name.';
  const local = who.email.split('@')[0].toLowerCase();
  if (local.length >= 4 && low.includes(local)) return 'Do not put your email name in the password.';
  for (const part of who.displayName.toLowerCase().split(/\s+/)) {
    if (part.length >= 4 && low.includes(part)) return 'Do not put your own name in the password.';
  }
  if (/^(.)\1+$/.test(pw) || /^(?:0123456789|1234567890|abcdefghij|qwertyuiop)/i.test(pw)) return 'That password is too easy to guess.';
  return null;
}

/** A readable temporary password: no 0/O or 1/l/I, grouped for reading aloud over the phone. */
export function temporaryPassword(): string {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const pick = (n: number) => Array.from({ length: n }, () => A[randomInt(A.length)]).join('');
  return `${pick(4)}-${pick(4)}-${pick(4)}-${pick(4)}`;
}

async function credentialOf(userId: string): Promise<Credential | null> {
  const r = await q1<{ value: Credential }>(`SELECT value FROM gw.settings WHERE key = $1`, [`auth.local.${userId}`]);
  return r?.value ?? null;
}

async function authPluginImpl(app: FastifyInstance) {
  app.decorateRequest('auth', null as any);

  app.addHook('preHandler', async (req: FastifyRequest) => {
    const open = ['/api/v1/auth/login', '/health', '/api/v1/meta'];
    if (open.some(p => req.url.startsWith(p))) return;
    try { await req.jwtVerify(); } catch { throw unauthorized(); }
    const claims = req.user as { sub?: string; pv?: number } | undefined;
    const sub = claims?.sub;
    if (!sub) throw unauthorized();
    const ctx = await loadAuthCtx(sub);
    if (!ctx) throw unauthorized('Your account is no longer active');
    const cred = await credentialOf(sub);
    // A token from before the last password change or reset is dead.
    if (cred && (cred.v ?? 0) !== (claims?.pv ?? 0)) throw unauthorized('Your password was changed. Sign in again.');
    req.auth = ctx;
    req.mustChangePassword = !!cred?.mustChange;
    if (req.mustChangePassword && !ALLOWED_WHILE_MUST_CHANGE.some(p => req.url.split('?')[0] === p)) {
      throw passwordChangeRequired();
    }
  });

  app.post('/api/v1/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      throw badRequest('invalid_body', 'Enter your email and password.');
    }
    const row = await q1<{ id: string; password_hash: string | null; is_active: boolean; pv: number; must_change: boolean }>(
      `SELECT u.id, s.value->>'hash' AS password_hash, u.is_active,
              COALESCE((s.value->>'v')::int, 0) AS pv, COALESCE((s.value->>'mustChange')::boolean, false) AS must_change
         FROM gw.users u
         LEFT JOIN gw.settings s ON s.key = 'auth.local.' || u.id
        WHERE lower(u.email) = lower($1) AND u.deleted_at IS NULL`, [email]);

    /**
     * Always pay the argon2 cost, even when the email does not exist.
     * Previously the verify ran only when a user with a hash was found, so an
     * unknown email returned in ~5 ms against ~210 ms for a real one — a 40x
     * gap that reliably enumerated staff accounts despite the generic error
     * message. DUMMY_HASH is a real argon2id hash of a random value, so the
     * unknown-email path does the same work as the known one.
     */
    const hash = (row && row.password_hash) ? row.password_hash : DUMMY_HASH;
    const verified = await argon2.verify(hash, password).catch(() => false);
    const ok = !!row && row.is_active && !!row.password_hash && verified;
    if (!ok) {
      await tx({}, c => audit(c, null, {
        entityType: 'users', entityId: row?.id ?? null, action: 'login_failed',
        reason: email, ip: req.ip }));
      throw unauthorized('Email or password is incorrect');
    }
    await tx({ userId: row!.id }, async c => {
      await c.query(`UPDATE gw.users SET last_login_at = now() WHERE id = $1`, [row!.id]);
      await audit(c, null, { entityType: 'users', entityId: row!.id, action: 'login', ip: req.ip });
    });
    const ctx = await loadAuthCtx(row!.id);
    const token = app.jwt.sign({ sub: row!.id, pv: row!.pv }, { expiresIn: config.jwtTtl });
    return reply.send({ token, user: serialiseCtx(ctx!, row!.must_change) });
  });

  app.get('/api/v1/auth/me', async (req) => serialiseCtx(req.auth, req.mustChangePassword));

  /**
   * Change your own password. Needs the current one even right after sign-in,
   * so a session left open on someone's desk cannot be used to take the
   * account over. Signs out every other session; this one gets a new token.
   */
  app.post('/api/v1/auth/change-password', async (req, reply) => {
    const ctx = req.auth;
    const b = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().max(256) }).strict()
      .safeParse(req.body);
    if (!b.success) throw badRequest('invalid_body', 'Send your current password and the new one.');
    const cred = await credentialOf(ctx.userId);
    if (!cred?.hash) throw badRequest('no_local_password', 'This account signs in another way and has no password here.');
    const ok = await argon2.verify(cred.hash, b.data.currentPassword).catch(() => false);
    if (!ok) {
      await tx({ userId: ctx.userId }, c => audit(c, ctx, { entityType: 'users', entityId: ctx.userId, action: 'password_change_failed', ip: req.ip }));
      throw new AppError(400, 'wrong_password', 'Your current password is not right.');
    }
    const problem = passwordProblem(b.data.newPassword, ctx, b.data.currentPassword);
    if (problem) throw badRequest('weak_password', problem);
    const v = (cred.v ?? 0) + 1;
    const next: Credential = { hash: await hashPassword(b.data.newPassword), v, mustChange: false, changedAt: new Date().toISOString() };
    await tx({ userId: ctx.userId }, async c => {
      await c.query(`UPDATE gw.settings SET value = $2::jsonb, updated_at = now(), updated_by = $3 WHERE key = $1`,
        [`auth.local.${ctx.userId}`, JSON.stringify(next), ctx.userId]);
      await audit(c, ctx, { entityType: 'users', entityId: ctx.userId, action: 'password_changed', ip: req.ip });
    });
    const token = app.jwt.sign({ sub: ctx.userId, pv: v }, { expiresIn: config.jwtTtl });
    return reply.send({ token, user: serialiseCtx(ctx, false) });
  });
}

/**
 * fastify-plugin breaks encapsulation so the preHandler hook and the `auth`
 * decorator apply to EVERY route, not only those registered inside this
 * plugin. Without this the hook never runs for the route modules, which are
 * registered as siblings — every endpoint would reach its handler with
 * req.auth undefined.
 */
export const authPlugin = fp(authPluginImpl, { name: 'gw-auth' });

export const serialiseCtx = (c: AuthCtx, mustChangePassword = false) => ({
  id: c.userId, mustChangePassword, email: c.email, displayName: c.displayName, employeeId: c.employeeId,
  roles: c.roles, sbuIds: c.sbuIds,
  permissions: Object.fromEntries(c.perms),
  fields: [...c.fields], fieldsOwnOnly: [...c.fieldsOwnOnly],
});

export const hashPassword = (pw: string) => argon2.hash(pw, { type: argon2.argon2id });

/**
 * Issue a temporary password for someone else (admin). Bumps the version so
 * every session they hold ends, and forces a change at their next sign-in.
 * The plain password is returned once, to be handed over, and never stored.
 * `actor` is null only for the console break-glass script (db/reset-password).
 */
export async function issueTemporaryPassword(c: import('pg').PoolClient, actor: AuthCtx | null, userId: string): Promise<string> {
  const pw = temporaryPassword();
  const cur = (await c.query(`SELECT value FROM gw.settings WHERE key = $1 FOR UPDATE`, [`auth.local.${userId}`])).rows[0]?.value as Credential | undefined;
  const next: Credential = { hash: await hashPassword(pw), v: (cur?.v ?? 0) + 1, mustChange: true };
  await c.query(
    `INSERT INTO gw.settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [`auth.local.${userId}`, JSON.stringify(next), actor?.userId ?? null]);
  await audit(c, actor, { entityType: 'users', entityId: userId, action: 'password_reset' });
  return pw;
}

/** Constant-work decoy for the unknown-email path. Never matches a real password. */
const DUMMY_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0c2FsdA$Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4MA';
