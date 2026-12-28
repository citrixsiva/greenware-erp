/**
 * Helpers shared by the three service-desk route modules (tickets,
 * service-assets, knowledge). The older modules each carry their own copy of
 * parse/guard/txCtx; these new ones share one instead of adding three more.
 */
import { z } from 'zod';
import type { AuthCtx, Scope } from '../core/types.js';
import { AppError, badRequest, conflict } from '../core/errors.js';
import { addSlaHours, slaHoursBetween, slaState, type SlaState } from '../core/sla.js';

export const uuid = z.string().uuid();
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD');
export const ccy = z.string().length(3).transform((s) => s.toUpperCase());
export const money = z.number().nonnegative().max(1e14);
export const text = (max = 255) => z.string().trim().min(1).max(max);
export const longText = z.string().trim().max(20_000);
export const idParam = z.object({ id: uuid });
export const limitQ = z.coerce.number().int().min(1).max(200).default(50);
export const cursorQ = z.string().max(500).optional();

export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw badRequest(
      'validation_failed',
      'Check the highlighted fields',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

function pgToApp(e: unknown): unknown {
  if (e instanceof AppError) return e;
  const err = e as { code?: string; constraint?: string } | null;
  switch (err?.code) {
    case '23503':
      return badRequest('invalid_reference',
        'A linked record (customer, contract, engineer, product or SBU) does not exist any more. Refresh the form and pick it again.');
    case '23505':
      return conflict('duplicate', 'That record already exists. Refresh and try again.');
    case '23514':
      return badRequest('invalid_value', 'One of the values is not allowed here. Check the dates and the drop-down choices.');
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
      return badRequest('invalid_value', 'A date, number or ID in the request is malformed or out of range.');
    default:
      return e;
  }
}
export async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw pgToApp(e);
  }
}

export const txCtx = (ctx: AuthCtx, scope: Scope) => ({
  userId: ctx.userId,
  employeeId: ctx.employeeId,
  sbuId: ctx.sbuIds[0] ?? null,
  scope,
});

export const likeTerm = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

export const encodeCursor = (offset: number) => Buffer.from(String(offset)).toString('base64url');
export function decodeCursor(c?: string): number {
  if (!c) return 0;
  const n = Number(Buffer.from(c, 'base64url').toString('utf8'));
  if (!Number.isInteger(n) || n < 0) throw badRequest('bad_cursor', 'That page marker is no longer valid. Reload the list.');
  return n;
}

/* ───────────────────────── ticket SLA, computed on read ───────────────────────── */

/** Statuses that stop the resolution clock (Workora's defaults). */
export const PAUSE_STATUSES = ['On Hold', 'Pending Customer', 'Pending Vendor', 'Pending Internal Team'] as const;
export const CLOSED_STATUSES = ['Resolved', 'Closed', 'Cancelled'] as const;
export const isPause = (s: string) => (PAUSE_STATUSES as readonly string[]).includes(s);
export const isClosed = (s: string) => (CLOSED_STATUSES as readonly string[]).includes(s);

export interface SlaClock {
  state: SlaState | 'None';
  elapsedHours: number;
  targetHours: number | null;
  dueAt: string | null;
  met: boolean | null;          // null while still running
}
export interface TicketSla { response: SlaClock; resolution: SlaClock; coverage: '8x5' | '24x7'; paused: boolean }

interface SlaInput {
  reported_at: Date | string;
  status: string;
  sla_coverage: '8x5' | '24x7';
  response_target_hours: number | string | null;
  resolution_target_hours: number | string | null;
  first_response_at: Date | string | null;
  resolved_at: Date | string | null;
  sla_paused_since: Date | string | null;
  sla_paused_hours: number | string;
}

const asDate = (v: Date | string | null) => (v == null ? null : v instanceof Date ? v : new Date(v));
const asNum = (v: number | string | null) => (v == null ? null : Number(v));

/**
 * Both clocks for one ticket.
 *
 * Response: from reported_at to the first response, never paused — it
 * measures how long the customer waited to hear from us.
 * Resolution: from reported_at to resolved_at, less every hour spent in a
 * pause status. While paused, the clock reads frozen at the moment the pause
 * began, and the due date moves out with it.
 */
export async function ticketSla(t: SlaInput, now = new Date()): Promise<TicketSla> {
  const cov = t.sla_coverage;
  const reported = asDate(t.reported_at)!;
  const firstResp = asDate(t.first_response_at);
  const resolved = asDate(t.resolved_at);
  const pausedSince = asDate(t.sla_paused_since);
  const pausedHours = Number(t.sla_paused_hours ?? 0);

  const clock = async (target: number | null, end: Date | null, deduct: number, frozenAt: Date | null): Promise<SlaClock> => {
    if (target == null) {
      return { state: 'None', elapsedHours: 0, targetHours: null, dueAt: null, met: null };
    }
    const until = end ?? frozenAt ?? now;
    const gross = await slaHoursBetween(reported, until, cov);
    const elapsed = Math.max(0, Math.round((gross - deduct) * 100) / 100);
    const due = await addSlaHours(reported, target + deduct, cov);
    if (end) {
      return { state: elapsed > target ? 'Breached' : 'Stopped', elapsedHours: elapsed, targetHours: target,
               dueAt: due.toISOString(), met: elapsed <= target };
    }
    const st = frozenAt ? 'Paused' : slaState(elapsed, target);
    return { state: st, elapsedHours: elapsed, targetHours: target, dueAt: frozenAt ? null : due.toISOString(), met: null };
  };

  // A cancelled ticket stops both clocks where they stood and is never a breach.
  const cancelled = t.status === 'Cancelled';
  const response = await clock(asNum(t.response_target_hours), firstResp ?? (cancelled ? now : null), 0, null);
  const resolution = await clock(asNum(t.resolution_target_hours), resolved ?? (cancelled ? now : null), pausedHours,
    !resolved && pausedSince ? pausedSince : null);
  if (cancelled) {
    response.met = null; resolution.met = null;
    if (response.state === 'Breached') response.state = 'Stopped';
    if (resolution.state === 'Breached') resolution.state = 'Stopped';
  }
  return { response, resolution, coverage: cov, paused: !!pausedSince && !resolved };
}

/**
 * A contract covers today when it has started, has not ended, and is live or
 * already renewed (an early renewal leaves the old contract covering until its
 * own end date; the new one covers only from its start).
 */
export const contractInForceSql = (a: string) =>
  `(${a}.status IN ('Active','Renewed') AND ${a}.start_date <= current_date AND ${a}.end_date >= current_date)`;
