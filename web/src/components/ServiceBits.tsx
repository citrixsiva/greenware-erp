import { fmtDateTime, fmtDec } from '../lib/format';
import { PRIORITY_LABEL, type TicketSlaClock } from '../lib/service-types';

/** SLA hours for display: minutes under an hour, otherwise hours to one decimal. */
export function fmtSlaHours(h: number | null | undefined): string {
  if (h == null) return '—';
  if (Math.abs(h) < 1) return `${Math.round(h * 60)}m`;
  return `${fmtDec(h, Number.isInteger(h) ? 0 : 1)}h`;
}

/** One SLA clock as a pill. "Stopped" shows whether the target was met. */
export function TicketSlaPill({ clock, label }: { clock: TicketSlaClock; label: 'Response' | 'Resolution' }) {
  if (clock.state === 'None') return <span className="muted" title={`No ${label.toLowerCase()} target set`}>—</span>;
  const tone =
    clock.state === 'Breached' ? 'crit'
    : clock.state === 'Approaching' ? 'warn'
    : clock.state === 'Paused' ? 'idle'
    : clock.state === 'Stopped' ? (clock.met ? 'ok' : 'crit')
    : 'ok';
  const text =
    clock.state === 'Stopped' ? (clock.met ? 'Met' : 'Missed')
    : clock.state === 'Within' ? 'On track'
    : clock.state;
  const due = clock.dueAt && clock.state !== 'Stopped' ? ` · due ${fmtDateTime(clock.dueAt)}` : '';
  return (
    <span
      className={`pill pill--${tone}`}
      title={`${label}: ${fmtDec(clock.elapsedHours, 2)} of ${fmtDec(clock.targetHours, 1)} SLA hours${due}`}
    >
      {text} <span className="mono">{fmtSlaHours(clock.elapsedHours)} / {fmtSlaHours(clock.targetHours)}</span>
    </span>
  );
}

export function PriorityChip({ priority }: { priority: string }) {
  const tone = priority === 'P1' ? 'crit' : priority === 'P2' ? 'warn' : undefined;
  return <span className={`chip chip--mono${tone ? ` chip--${tone}` : ''}`} title={PRIORITY_LABEL[priority]}>{priority} · {PRIORITY_LABEL[priority]}</span>;
}

const TONE: Record<string, string> = {
  New: 'info', Open: 'info', Assigned: 'info', 'In Progress': 'info', Reopened: 'warn', Escalated: 'crit',
  'On Hold': 'idle', 'Pending Customer': 'idle', 'Pending Vendor': 'idle', 'Pending Internal Team': 'idle',
  Resolved: 'ok', Closed: 'ok', Cancelled: 'idle',
  Active: 'ok', Upcoming: 'info', Expiring: 'warn', Lapsed: 'crit', Expired: 'crit', Renewed: 'idle', Terminated: 'idle', Draft: 'idle',
  Suspended: 'warn', 'In Review': 'warn', Published: 'ok', Archived: 'idle',
  'To Do': 'idle', Done: 'ok',
  // orders
  Submitted: 'warn', Returned: 'crit', Approved: 'ok',
  // projects and tasks
  Created: 'info', Planning: 'info', ReadyToStart: 'info', InProgress: 'info', OnHold: 'idle', Delayed: 'crit',
  ReadyForSignoff: 'warn', SignedOff: 'ok', Completed: 'ok', NotStarted: 'idle', Planned: 'info',
};
const LABEL: Record<string, string> = {
  ReadyToStart: 'Ready to start', InProgress: 'In progress', OnHold: 'On hold', ReadyForSignoff: 'Ready for sign-off',
  SignedOff: 'Signed off', NotStarted: 'Not started',
};
export function ServicePill({ value }: { value: string }) {
  return <span className={`pill pill--${TONE[value] ?? 'idle'}`}>{LABEL[value] ?? value}</span>;
}

/** Red / amber / green as a dot with its word, never colour alone. */
export function RagDot({ rag }: { rag: string }) {
  const tone = rag === 'Red' ? 'crit' : rag === 'Amber' ? 'warn' : 'ok';
  return <span className={`pill pill--${tone}`} title={`Health: ${rag}`}>{rag}</span>;
}

/** Progress as a thin bar with the number beside it. */
export function Progress({ pct }: { pct: number }) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  return (
    <span className="progress" title={`${v}% complete`}>
      <span className="progress__track"><span className="progress__fill" style={{ width: `${v}%` }} /></span>
      <span className="mono">{v}%</span>
    </span>
  );
}

/** Days to expiry as a chip: red once past, amber inside the window. */
export function ExpiryChip({ days, window = 90 }: { days: number | null; window?: number }) {
  if (days == null) return <span className="muted">No expiry</span>;
  if (days < 0) return <span className="chip chip--crit chip--mono">{-days} d ago</span>;
  if (days <= window) return <span className="chip chip--warn chip--mono">{days} d</span>;
  return <span className="chip chip--mono">{days} d</span>;
}
