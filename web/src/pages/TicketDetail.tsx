import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useAuth, useCan } from '../lib/auth';
import { dubaiToday, fmtDate, fmtDateTime, fmtDec } from '../lib/format';
import { useBootstrap, useEmployees } from '../lib/hooks';
import type { KbRow, TicketDetail as Ticket } from '../lib/service-types';
import { FormDialog, MessageDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { PriorityChip, ServicePill, TicketSlaPill } from '../components/ServiceBits';
import { DataView, EmptyState, Field, Kpi, Notice, PageHead, Panel, PlusIcon } from '../components/ui';
import { useTicketMeta } from './Tickets';

type Dlg = null | { kind: 'status'; to: string } | { kind: 'edit' } | { kind: 'worklog' } | { kind: 'task' }
  | { kind: 'engineer' } | { kind: 'link' } | { kind: 'kb' } | { kind: 'reverse'; worklogId: string };

/** Where a ticket can go from where it is. Cancel only for those who may approve. */
function nextStatuses(status: string, canCancel: boolean): string[] {
  if (status === 'Cancelled') return [];
  if (status === 'Closed') return ['Reopened'];
  if (status === 'Resolved') return ['Closed', 'Reopened'];
  const all = ['In Progress', 'On Hold', 'Pending Customer', 'Pending Vendor', 'Pending Internal Team', 'Escalated', 'Resolved', 'Closed'];
  if (canCancel) all.push('Cancelled');
  return all.filter((s) => s !== status);
}

function StatusDialog({ t, to, onClose, onDone }: { t: Ticket; to: string; onClose: () => void; onDone: (x: Ticket) => void }) {
  const meta = useTicketMeta();
  const needsResolution = to === 'Resolved' || (to === 'Closed' && !t.resolved_at);
  const [remarks, setRemarks] = useState('');
  const [resolution, setResolution] = useState(t.resolution ?? '');
  const [resolutionCode, setResolutionCode] = useState(t.resolution_code ?? '');
  const [closureCode, setClosureCode] = useState(t.closure_code ?? 'Resolved and confirmed');
  const [vendorCaseRef, setVendorCaseRef] = useState(t.vendor_case_ref ?? '');
  const pause = ['On Hold', 'Pending Customer', 'Pending Vendor', 'Pending Internal Team'].includes(to);
  const reasonRequired = to === 'Cancelled' || to === 'Reopened';
  return (
    <FormDialog
      title={`Move ${t.ticket_no} to ${to}`}
      submitLabel={to === 'Cancelled' ? 'Cancel ticket' : `Move to ${to}`}
      danger={to === 'Cancelled'}
      onClose={onClose}
      disabled={(reasonRequired && remarks.trim().length < 3) || (needsResolution && (!resolution.trim() || !resolutionCode))
        || (to === 'Pending Vendor' && !vendorCaseRef.trim())}
      onSubmit={async () => {
        const r = await api.post<{ data: Ticket }>(`/tickets/${t.id}/status`, {
          status: to,
          remarks: remarks.trim() || null,
          resolution: needsResolution ? resolution.trim() : undefined,
          resolutionCode: needsResolution ? resolutionCode : undefined,
          closureCode: to === 'Closed' ? closureCode : undefined,
          vendorCaseRef: to === 'Pending Vendor' ? vendorCaseRef.trim() : undefined,
        });
        onDone(r.data);
      }}
    >
      {pause ? <Notice tone="info">The resolution clock stops while the ticket is {to.toLowerCase()} and starts again when it moves on.</Notice> : null}
      {to === 'Pending Vendor' ? (
        <Field label="Vendor case number" required hint="So anyone on the team can chase the vendor.">
          {(p) => <input {...p} className="input" value={vendorCaseRef} onChange={(e) => setVendorCaseRef(e.target.value)} />}
        </Field>
      ) : null}
      {needsResolution ? (
        <>
          <Field label="What fixed it" required hint="Write it so the next engineer can repeat it.">
            {(p) => <textarea {...p} className="textarea" rows={4} value={resolution} onChange={(e) => setResolution(e.target.value)} />}
          </Field>
          <Field label="Resolution code" required>
            {(p) => (
              <select {...p} className="select" value={resolutionCode} onChange={(e) => setResolutionCode(e.target.value)}>
                <option value="">Choose…</option>
                {(meta.data?.resolutionCodes ?? []).map((x) => <option key={x}>{x}</option>)}
              </select>
            )}
          </Field>
        </>
      ) : null}
      {to === 'Closed' ? (
        <Field label="Closure code" required>
          {(p) => (
            <select {...p} className="select" value={closureCode} onChange={(e) => setClosureCode(e.target.value)}>
              {(meta.data?.closureCodes ?? []).filter((x) => x !== 'Cancelled').map((x) => <option key={x}>{x}</option>)}
            </select>
          )}
        </Field>
      ) : null}
      <Field label={reasonRequired ? 'Why' : 'Remarks'} required={reasonRequired}>
        {(p) => <textarea {...p} className="textarea" rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />}
      </Field>
    </FormDialog>
  );
}

function EditDialog({ t, onClose, onDone }: { t: Ticket; onClose: () => void; onDone: (x: Ticket) => void }) {
  const meta = useTicketMeta();
  const boot = useBootstrap();
  const employees = useEmployees();
  const [subject, setSubject] = useState(t.subject);
  const [description, setDescription] = useState(t.description);
  const [internalNotes, setInternalNotes] = useState(t.internal_notes ?? '');
  const [priority, setPriority] = useState(t.priority);
  const [impact, setImpact] = useState(t.impact);
  const [urgency, setUrgency] = useState(t.urgency);
  const [sbuId, setSbuId] = useState(t.sbu_id);
  const [level, setLevel] = useState(t.level);
  const [mode, setMode] = useState(t.mode);
  const [scopeType, setScopeType] = useState(t.scope_type);
  const [primary, setPrimary] = useState(t.primary_engineer_id ?? '');
  const [secondary, setSecondary] = useState(t.secondary_engineer_id ?? '');
  const [dueDate, setDueDate] = useState(t.due_date ?? '');
  const sel = (label: string, value: string, set: (v: string) => void, opts: string[]) => (
    <Field label={label}>{(p) => <select {...p} className="select" value={value} onChange={(e) => set(e.target.value)}>{opts.map((o) => <option key={o}>{o}</option>)}</select>}</Field>
  );
  return (
    <FormDialog
      title={`Edit ${t.ticket_no}`}
      submitLabel="Save changes"
      wide
      onClose={onClose}
      onSubmit={async () => {
        const body: Record<string, unknown> = { rowVersion: t.row_version };
        const diff = (k: string, a: unknown, b: unknown) => { if (a !== b) body[k] = a; };
        diff('subject', subject.trim(), t.subject); diff('description', description.trim(), t.description);
        diff('internalNotes', internalNotes.trim() || null, t.internal_notes ?? null);
        diff('priority', priority, t.priority); diff('impact', impact, t.impact); diff('urgency', urgency, t.urgency);
        diff('sbuId', sbuId, t.sbu_id); diff('level', level, t.level); diff('mode', mode, t.mode); diff('scopeType', scopeType, t.scope_type);
        diff('primaryEngineerId', primary || null, t.primary_engineer_id); diff('secondaryEngineerId', secondary || null, t.secondary_engineer_id);
        diff('dueDate', dueDate || null, t.due_date);
        if (Object.keys(body).length === 1) return;
        const r = await api.patch<{ data: Ticket }>(`/tickets/${t.id}`, body);
        onDone(r.data);
      }}
    >
      <Field label="Subject" required>{(p) => <input {...p} className="input" value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
      <Field label="Description" required>{(p) => <textarea {...p} className="textarea" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Priority" hint="Changing it moves the SLA targets.">
          {(p) => <select {...p} className="select" value={priority} onChange={(e) => setPriority(e.target.value as Ticket['priority'])}>{(meta.data?.priorities ?? []).map((x) => <option key={x.code} value={x.code}>{x.code} · {x.label}</option>)}</select>}
        </Field>
        {sel('Impact', impact, setImpact, meta.data?.impacts ?? [])}
        {sel('Urgency', urgency, setUrgency, meta.data?.urgencies ?? [])}
        {sel('Level', level, setLevel, meta.data?.levels ?? [])}
      </div>
      <div className="form-grid">
        <Field label="SBU">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}</select>}</Field>
        {sel('Mode', mode, setMode, meta.data?.modes ?? [])}
        {sel('Scope', scopeType, setScopeType, meta.data?.scopeTypes ?? [])}
        <Field label="Due date">{(p) => <input {...p} className="input" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />}</Field>
      </div>
      <div className="form-grid">
        <Field label="Primary engineer">{(p) => <select {...p} className="select" value={primary} onChange={(e) => setPrimary(e.target.value)}><option value="">Unassigned</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
        <Field label="Secondary engineer">{(p) => <select {...p} className="select" value={secondary} onChange={(e) => setSecondary(e.target.value)}><option value="">None</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
      </div>
      <Field label="Internal notes" hint="Never shown to the customer.">{(p) => <textarea {...p} className="textarea" rows={2} value={internalNotes} onChange={(e) => setInternalNotes(e.target.value)} />}</Field>
    </FormDialog>
  );
}

function WorklogDialog({ t, onClose, onDone }: { t: Ticket; onClose: () => void; onDone: (x: Ticket) => void }) {
  const meta = useTicketMeta();
  const [workDate, setWorkDate] = useState(dubaiToday());
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [hours, setHours] = useState('');
  const [workType, setWorkType] = useState('Support');
  const [billable, setBillable] = useState(t.scope_type !== 'In-scope');
  const [taskId, setTaskId] = useState('');
  const [description, setDescription] = useState('');
  const timed = start && end;
  return (
    <FormDialog
      title={`Log time on ${t.ticket_no}`}
      submitLabel="Log time"
      onClose={onClose}
      disabled={!description.trim() || (!timed && !hours)}
      onSubmit={async () => {
        const r = await api.post<{ data: Ticket }>(`/tickets/${t.id}/worklogs`, {
          workDate, startTime: start || null, endTime: end || null, durationHours: timed ? undefined : Number(hours),
          workType, billable, taskId: taskId || null, description: description.trim(),
        });
        onDone(r.data);
      }}
    >
      <div className="form-grid">
        <Field label="Date">{(p) => <input {...p} className="input" type="date" value={workDate} max={dubaiToday()} onChange={(e) => setWorkDate(e.target.value)} />}</Field>
        <Field label="From">{(p) => <input {...p} className="input" type="time" value={start} onChange={(e) => setStart(e.target.value)} />}</Field>
        <Field label="To">{(p) => <input {...p} className="input" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />}</Field>
        <Field label="Or hours" hint="If you did not note the times.">{(p) => <input {...p} className="input" type="number" min={0.25} step={0.25} max={24} value={hours} disabled={!!timed} onChange={(e) => setHours(e.target.value)} />}</Field>
      </div>
      <div className="form-grid">
        <Field label="Type">{(p) => <select {...p} className="select" value={workType} onChange={(e) => setWorkType(e.target.value)}>{(meta.data?.workTypes ?? []).map((x) => <option key={x}>{x}</option>)}</select>}</Field>
        <Field label="Sub-task">{(p) => <select {...p} className="select" value={taskId} onChange={(e) => setTaskId(e.target.value)}><option value="">The ticket itself</option>{t.tasks.map((k) => <option key={k.id} value={k.id}>{k.title}</option>)}</select>}</Field>
        <label className="field" style={{ alignSelf: 'end' }}>
          <span><input type="checkbox" checked={billable} onChange={(e) => setBillable(e.target.checked)} /> Billable</span>
        </label>
      </div>
      <Field label="What you did" required>{(p) => <textarea {...p} className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
      <p className="sub">Logged time cannot be edited. A mistake is reversed with an equal negative entry, so the billing record stays whole.</p>
    </FormDialog>
  );
}

function TaskDialog({ t, onClose, onDone }: { t: Ticket; onClose: () => void; onDone: (x: Ticket) => void }) {
  const employees = useEmployees();
  const boot = useBootstrap();
  const [title, setTitle] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [sbuId, setSbuId] = useState(t.sbu_id);
  const [dueDate, setDueDate] = useState('');
  const [estimatedHours, setEstimatedHours] = useState('');
  return (
    <FormDialog title="New sub-task" submitLabel="Add sub-task" onClose={onClose} disabled={!title.trim()}
      onSubmit={async () => {
        const r = await api.post<{ data: Ticket }>(`/tickets/${t.id}/tasks`, {
          title: title.trim(), assigneeId: assigneeId || null, sbuId, dueDate: dueDate || null,
          estimatedHours: estimatedHours ? Number(estimatedHours) : null, priority: t.priority,
        });
        onDone(r.data);
      }}>
      <Field label="Title" required>{(p) => <input {...p} className="input" value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Assignee">{(p) => <select {...p} className="select" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}><option value="">Unassigned</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
        <Field label="SBU">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}</select>}</Field>
        <Field label="Due">{(p) => <input {...p} className="input" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />}</Field>
        <Field label="Estimate (h)">{(p) => <input {...p} className="input" type="number" min={0} step={0.5} value={estimatedHours} onChange={(e) => setEstimatedHours(e.target.value)} />}</Field>
      </div>
    </FormDialog>
  );
}

function PickDialog<T extends { id: string }>({ title, label, submit, load, render, onClose, onPick }: {
  title: string; label: string; submit: string; load: (q: string) => Promise<T[]>; render: (x: T) => string;
  onClose: () => void; onPick: (id: string) => Promise<void>;
}) {
  const [term, setTerm] = useState('');
  const [chosen, setChosen] = useState('');
  const res = useQuery({ queryKey: ['pick', title, term], enabled: term.trim().length >= 2, queryFn: () => load(term.trim()) });
  return (
    <FormDialog title={title} submitLabel={submit} onClose={onClose} disabled={!chosen} onSubmit={() => onPick(chosen)}>
      <Field label={label}>{(p) => <input {...p} className="input" type="search" value={term} onChange={(e) => { setTerm(e.target.value); setChosen(''); }} placeholder="Type to search…" />}</Field>
      {term.trim().length >= 2 ? (
        <Field label="Results">
          {(p) => (
            <select {...p} className="select" size={6} value={chosen} onChange={(e) => setChosen(e.target.value)}>
              {(res.data ?? []).map((x) => <option key={x.id} value={x.id}>{render(x)}</option>)}
            </select>
          )}
        </Field>
      ) : null}
    </FormDialog>
  );
}

export default function TicketDetail() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const canEdit = useCan('tickets.edit');
  const canCancel = useCan('tickets.approve');
  const canWriteKb = useCan('knowledge.create');
  const employees = useEmployees();
  const [dlg, setDlg] = useState<Dlg>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [internal, setInternal] = useState(false);
  const [posting, setPosting] = useState(false);

  const query = useQuery({ queryKey: ['ticket', id], queryFn: async () => (await api.get<{ data: Ticket }>(`/tickets/${id}`)).data });
  const put = (t: Ticket) => { qc.setQueryData(['ticket', id], t); void qc.invalidateQueries({ queryKey: ['tickets'] }); };
  const act = async (fn: () => Promise<{ data: Ticket }>, msg: string) => {
    try { const r = await fn(); put(r.data); toast.push('ok', msg); } catch (e) { setBlocked(errorMessage(e)); }
  };

  return (
    <DataView query={query} label="Loading the ticket">
      {(t) => {
        const closed = ['Resolved', 'Closed', 'Cancelled'].includes(t.status);
        const moves = canEdit ? nextStatuses(t.status, canCancel) : [];
        const mine = !!user?.employeeId && t.primary_engineer_id === user.employeeId;
        return (
          <>
            <PageHead
              crumbs={<><Link to="/tickets">Tickets</Link> / <span className="mono">{t.ticket_no}</span></>}
              title={t.subject}
              sub={<><ServicePill value={t.status} /> <PriorityChip priority={t.priority} /> · <Link to={`/customers?q=${encodeURIComponent(t.customer_code)}`}>{t.customer_name}</Link> · {t.sbu_code} · {t.ticket_type}</>}
              actions={canEdit ? (
                <>
                  {!mine && !closed && user?.employeeId ? (
                    <button type="button" className="btn" onClick={() => void act(() => api.patch(`/tickets/${t.id}`, { primaryEngineerId: user.employeeId, rowVersion: t.row_version }), 'Assigned to you.')}>Take it</button>
                  ) : null}
                  {t.status !== 'Closed' && t.status !== 'Cancelled' ? <button type="button" className="btn" onClick={() => setDlg({ kind: 'edit' })}>Edit</button> : null}
                  {moves.length ? (
                    <select className="select" value="" aria-label="Move to status" onChange={(e) => e.target.value && setDlg({ kind: 'status', to: e.target.value })} style={{ width: 'auto' }}>
                      <option value="">Move to…</option>
                      {moves.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  ) : null}
                </>
              ) : null}
            />

            <div className="kpis">
              <Kpi label="Response" value={<TicketSlaPill clock={t.sla.response} label="Response" />} sub={t.first_response_at ? `answered ${fmtDateTime(t.first_response_at)}` : t.sla.response.dueAt ? `due ${fmtDateTime(t.sla.response.dueAt)}` : 'no target'} />
              <Kpi label="Resolution" value={<TicketSlaPill clock={t.sla.resolution} label="Resolution" />} sub={t.resolved_at ? `resolved ${fmtDateTime(t.resolved_at)}` : t.sla.paused ? 'clock paused' : t.sla.resolution.dueAt ? `due ${fmtDateTime(t.sla.resolution.dueAt)}` : 'no target'} />
              <Kpi label="Cover" value={t.sla.coverage} sub={t.contract_no ? `from ${t.contract_no}` : 'standard matrix'} />
              <Kpi label="Engineer" value={t.primary_engineer_name ?? '—'} sub={t.secondary_engineer_name ? `with ${t.secondary_engineer_name}` : t.level} />
              <Kpi label="Time booked" value={`${fmtDec(t.hours.total, 2)} h`} sub={`${fmtDec(t.hours.billable, 2)} h billable`} />
              <Kpi label="Raised" value={fmtDate(t.reported_at)} sub={`${t.source}${t.created_by_name ? ` · by ${t.created_by_name}` : ''}`} />
            </div>

            <div className="split split--wide">
              <div className="stack">
                <Panel title="Description">
                  <p className="prewrap">{t.description}</p>
                  {t.internal_notes ? <Notice tone="info" title="Internal">{t.internal_notes}</Notice> : null}
                  {t.resolution ? (['Resolved', 'Closed'].includes(t.status)
                    ? <Notice tone="ok" title={`Resolved · ${t.resolution_code ?? ''}`}>{t.resolution}</Notice>
                    : <Notice tone="warn" title={`Earlier fix, before it was reopened · ${t.resolution_code ?? ''}`}>{t.resolution}</Notice>) : null}
                </Panel>

                <Panel title="Conversation" count={t.comments.length}>
                  {t.comments.length === 0 ? <p className="muted">No messages yet. The first reply to the customer stops the response clock.</p> : (
                    <ul className="timeline">
                      {t.comments.map((c) => (
                        <li key={c.id} className="timeline__item">
                          <div className="timeline__head">
                            <span className="mono">{fmtDateTime(c.created_at)}</span> · {c.author_name ?? 'System'}
                            {c.is_internal ? <span className="chip chip--accent" style={{ marginLeft: 6 }}>Internal</span> : null}
                          </div>
                          <div className="prewrap">{c.body}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {canEdit && t.status !== 'Cancelled' ? (
                    <form className="stack" style={{ marginTop: 12 }} onSubmit={async (e) => {
                      e.preventDefault();
                      if (!comment.trim()) return;
                      setPosting(true);
                      await act(() => api.post(`/tickets/${t.id}/comments`, { body: comment.trim(), isInternal: internal }), internal ? 'Note added.' : 'Reply recorded.');
                      setComment(''); setPosting(false);
                    }}>
                      <textarea className="textarea" rows={3} value={comment} onChange={(e) => setComment(e.target.value)}
                        placeholder={internal ? 'Internal note — the customer never sees this' : 'Reply to the customer'} aria-label="Reply or internal note" />
                      <div className="row">
                        <label><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note</label>
                        <button type="submit" className="btn btn--primary right" disabled={posting || !comment.trim()}>{internal ? 'Add note' : 'Send reply'}</button>
                      </div>
                    </form>
                  ) : null}
                </Panel>

                <Panel title="Sub-tasks" count={t.tasks.length} flush actions={canEdit && !closed ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ kind: 'task' })}><PlusIcon /> Add</button> : null}>
                  {t.tasks.length === 0 ? <EmptyState title="No sub-tasks" hint="Split the work when more than one engineer or SBU is involved." /> : (
                    <div className="table-wrap">
                      <table className="t">
                        <thead><tr><th>Task</th><th>Assignee</th><th>Due</th><th className="num">Logged</th><th>Status</th></tr></thead>
                        <tbody>
                          {t.tasks.map((k) => (
                            <tr key={k.id}>
                              <td className="wrap">{k.title}{k.sbu_code ? <span className="sub">{k.sbu_code}</span> : null}</td>
                              <td>{k.assignee_name ?? <span className="muted">Unassigned</span>}</td>
                              <td>{k.due_date ? fmtDate(k.due_date) : <span className="muted">—</span>}</td>
                              <td className="num">{fmtDec(k.logged_hours, 1)}{k.estimated_hours ? ` / ${fmtDec(k.estimated_hours, 1)}` : ''} h</td>
                              <td>
                                {canEdit ? (
                                  <select className="select" value={k.status} aria-label="Sub-task status"
                                    onChange={(e) => void act(() => api.patch(`/ticket-tasks/${k.id}`, { status: e.target.value }), 'Sub-task updated.')}>
                                    {['To Do', 'In Progress', 'Done', 'Cancelled'].map((s) => <option key={s}>{s}</option>)}
                                  </select>
                                ) : <ServicePill value={k.status} />}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Panel>

                <Panel title="Worklog" count={t.worklogs.length} flush actions={canEdit && t.status !== 'Cancelled' ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ kind: 'worklog' })}><PlusIcon /> Log time</button> : null}>
                  {t.worklogs.length === 0 ? <EmptyState title="No time booked" hint="Every hour on a chargeable or out-of-scope ticket is billing evidence." /> : (
                    <div className="table-wrap">
                      <table className="t">
                        <thead><tr><th>Date</th><th>Engineer</th><th>Work</th><th className="num">Hours</th><th /></tr></thead>
                        <tbody>
                          {t.worklogs.map((w) => (
                            <tr key={w.id} className={w.corrected || w.corrects_id ? 'muted' : undefined}>
                              <td className="nowrap">{fmtDate(w.work_date)}{w.start_time ? <span className="sub">{w.start_time.slice(0, 5)}–{w.end_time?.slice(0, 5)}</span> : null}</td>
                              <td>{w.employee_name}</td>
                              <td className="wrap">{w.description}<span className="sub">{w.work_type}{w.billable ? ' · billable' : ''}{w.corrected ? ' · reversed' : ''}</span></td>
                              <td className="num">{fmtDec(w.duration_hours, 2)}</td>
                              <td>{canEdit && !w.corrects_id && !w.corrected ? <button type="button" className="btn btn--sm btn--ghost" onClick={() => setDlg({ kind: 'reverse', worklogId: w.id })}>Reverse</button> : null}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Panel>
              </div>

              <div className="stack">
                <Panel title="Customer and cover">
                  <dl className="kv">
                    <dt>Caller</dt><dd>{t.contact_name ?? t.requester_name ?? <span className="muted">Not recorded</span>}{(t.contact_phone ?? t.requester_phone) ? <span className="sub">{t.contact_phone ?? t.requester_phone}</span> : null}{(t.contact_email ?? t.requester_email) ? <span className="sub">{t.contact_email ?? t.requester_email}</span> : null}</dd>
                    <dt>Account manager</dt><dd>{t.account_manager_name ?? <span className="muted">—</span>}</dd>
                    <dt>Contract</dt><dd>{t.contract_no ? <><Link to={`/contracts/${t.contract_id}`} className="id">{t.contract_no}</Link><span className="sub">{t.contract_title} · to {fmtDate(t.contract_end_date)}</span>{t.contract_coverage ? <span className="sub">{t.contract_coverage}</span> : null}</> : <span className="chip chip--warn">{t.scope_type}</span>}</dd>
                    {t.licence_no ? <><dt>Licence</dt><dd><Link to={`/licences/${t.licence_id}`} className="id">{t.licence_no}</Link><span className="sub">{t.licence_product}{t.licence_expiry ? ` · expires ${fmtDate(t.licence_expiry)}` : ''}</span></dd></> : null}
                    {t.manufacturer_name ? <><dt>Vendor support</dt><dd>{t.manufacturer_name}{t.support_phone ? <span className="sub">{t.support_phone}</span> : null}{t.support_portal ? <span className="sub"><a href={t.support_portal} target="_blank" rel="noreferrer">{t.support_portal}</a></span> : null}{t.vendor_case_ref ? <span className="sub">Case {t.vendor_case_ref}</span> : null}</dd></> : null}
                  </dl>
                </Panel>

                <Panel title="Classification">
                  <dl className="kv">
                    <dt>Category</dt><dd>{t.category}{t.subcategory ? ` · ${t.subcategory}` : ''}</dd>
                    <dt>Impact / urgency</dt><dd>{t.impact} · {t.urgency}</dd>
                    <dt>Support</dt><dd>{t.support_type} · {t.mode} · {t.level}</dd>
                    {t.due_date ? <><dt>Due date</dt><dd>{fmtDate(t.due_date)}</dd></> : null}
                    {t.parent_ticket_no ? <><dt>Parent</dt><dd><Link to={`/tickets/${t.parent_ticket_id}`} className="id">{t.parent_ticket_no}</Link></dd></> : null}
                  </dl>
                </Panel>

                <Panel title="Engineers" count={t.engineers.length + (t.primary_engineer_id ? 1 : 0)} actions={canEdit && !closed ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ kind: 'engineer' })}><PlusIcon /> Add</button> : null}>
                  <ul className="plain">
                    {t.primary_engineer_name ? <li><strong>{t.primary_engineer_name}</strong> <span className="muted">primary</span></li> : null}
                    {t.engineers.map((e) => (
                      <li key={e.id}>{e.full_name}{canEdit && !closed ? <button type="button" className="linklike" style={{ marginLeft: 8 }} onClick={() => void act(() => api.del(`/tickets/${t.id}/engineers/${e.id}`), 'Removed.')}>remove</button> : null}</li>
                    ))}
                    {!t.primary_engineer_name && t.engineers.length === 0 ? <li className="muted">Nobody yet</li> : null}
                  </ul>
                </Panel>

                <Panel title="Linked tickets" count={t.links.length + t.children.length} actions={canEdit ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ kind: 'link' })}><PlusIcon /> Link</button> : null}>
                  {t.links.length + t.children.length === 0 ? <p className="muted">None.</p> : (
                    <ul className="plain">
                      {t.children.map((c) => <li key={c.id}><Link to={`/tickets/${c.id}`} className="id">{c.ticket_no}</Link> {c.subject} <ServicePill value={c.status} /> <span className="muted">child</span></li>)}
                      {t.links.map((c) => <li key={c.id}><Link to={`/tickets/${c.id}`} className="id">{c.ticket_no}</Link> {c.subject} <ServicePill value={c.status} /></li>)}
                    </ul>
                  )}
                </Panel>

                <Panel title="Knowledge" count={t.articles.length} actions={canEdit ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ kind: 'kb' })}><PlusIcon /> Link article</button> : null}>
                  {t.articles.length === 0 ? <p className="muted">No article linked.</p> : (
                    <ul className="plain">{t.articles.map((a) => <li key={a.id}><Link to={`/kb/${a.id}`} className="id">{a.article_no}</Link> {a.title}</li>)}</ul>
                  )}
                  {canWriteKb && t.resolution ? <Link to={`/kb/new?ticket=${t.id}`} className="btn btn--sm" style={{ marginTop: 8 }}>Write an article from this fix</Link> : null}
                </Panel>

                <Panel title="History" count={t.history.length}>
                  <ul className="timeline">
                    {t.history.map((h) => (
                      <li key={h.id} className="timeline__item">
                        <div className="timeline__head"><span className="mono">{fmtDateTime(h.changed_at)}</span> · {h.changed_by_name ?? 'System'}</div>
                        <div>{h.from_status ? <>{h.from_status} → </> : null}<strong>{h.to_status}</strong></div>
                        {h.remarks ? <div className="muted prewrap">{h.remarks}</div> : null}
                      </li>
                    ))}
                  </ul>
                </Panel>
              </div>
            </div>

            {dlg?.kind === 'status' ? <StatusDialog t={t} to={dlg.to} onClose={() => setDlg(null)} onDone={(x) => { put(x); toast.push('ok', `Moved to ${dlg.to}.`); }} /> : null}
            {dlg?.kind === 'edit' ? <EditDialog t={t} onClose={() => setDlg(null)} onDone={(x) => { put(x); toast.push('ok', 'Ticket updated.'); }} /> : null}
            {dlg?.kind === 'worklog' ? <WorklogDialog t={t} onClose={() => setDlg(null)} onDone={(x) => { put(x); toast.push('ok', 'Time logged.'); }} /> : null}
            {dlg?.kind === 'task' ? <TaskDialog t={t} onClose={() => setDlg(null)} onDone={(x) => { put(x); toast.push('ok', 'Sub-task added.'); }} /> : null}
            {dlg?.kind === 'reverse' ? (
              <ReverseDialog worklogId={dlg.worklogId} onClose={() => setDlg(null)} onDone={(x) => { put(x); toast.push('ok', 'Entry reversed.'); }} />
            ) : null}
            {dlg?.kind === 'engineer' ? (
              <FormDialog title="Add an engineer" submitLabel="Add" onClose={() => setDlg(null)} onSubmit={async () => {
                const el = document.getElementById('add-eng') as HTMLSelectElement | null;
                if (!el?.value) return;
                const r = await api.post<{ data: Ticket }>(`/tickets/${t.id}/engineers`, { employeeId: el.value });
                put(r.data);
              }}>
                <Field label="Engineer">{(p) => <select {...p} id="add-eng" className="select">{(employees.data ?? []).filter((e) => e.id !== t.primary_engineer_id && !t.engineers.some((x) => x.id === e.id)).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
              </FormDialog>
            ) : null}
            {dlg?.kind === 'link' ? (
              <PickDialog<{ id: string; ticket_no: string; subject: string }>
                title="Link a ticket" label="Ticket number or subject" submit="Link"
                load={async (q) => (await api.get<{ data: { id: string; ticket_no: string; subject: string }[] }>('/tickets', { view: 'all', q, limit: 20 })).data.filter((x) => x.id !== t.id)}
                render={(x) => `${x.ticket_no} · ${x.subject}`}
                onClose={() => setDlg(null)}
                onPick={async (otherId) => { const r = await api.post<{ data: Ticket }>(`/tickets/${t.id}/links`, { ticketId: otherId }); put(r.data); }}
              />
            ) : null}
            {dlg?.kind === 'kb' ? (
              <PickDialog<KbRow>
                title="Link a knowledge article" label="Search articles" submit="Link"
                load={async (q) => (await api.get<{ data: KbRow[] }>('/kb', { q, limit: 20 })).data}
                render={(a) => `${a.article_no} · ${a.title}`}
                onClose={() => setDlg(null)}
                onPick={async (articleId) => { await api.post(`/tickets/${t.id}/kb`, { articleId }); await query.refetch(); }}
              />
            ) : null}
            {blocked ? <MessageDialog title="That could not be done" message={blocked} onClose={() => setBlocked(null)} /> : null}
          </>
        );
      }}
    </DataView>
  );
}

function ReverseDialog({ worklogId, onClose, onDone }: { worklogId: string; onClose: () => void; onDone: (x: Ticket) => void }) {
  const [reason, setReason] = useState('');
  return (
    <FormDialog title="Reverse a time entry" submitLabel="Reverse entry" danger onClose={onClose} disabled={reason.trim().length < 3}
      onSubmit={async () => { const r = await api.post<{ data: Ticket }>(`/ticket-worklogs/${worklogId}/reverse`, { reason: reason.trim() }); onDone(r.data); }}>
      <p>An equal negative entry is added and both stay on the record.</p>
      <Field label="Why" required>{(p) => <input {...p} className="input" value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
    </FormDialog>
  );
}
