import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useAuth, useCan } from '../lib/auth';
import { dubaiToday, fmtDate, fmtDec } from '../lib/format';
import type { ProjectRow, TimeEntry } from '../lib/order-types';
import { FormDialog, MessageDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { EmptyState, Field, Kpi, LoadingState, Notice, PageHead, Panel, PlusIcon } from '../components/ui';
import { LogTime } from './Projects';

/** Monday of the week containing `iso`, Dubai dates. */
function weekStart(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
const addDays = (iso: string, n: number) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

function Status({ e }: { e: TimeEntry }) {
  if (e.approved_at) return <span className="pill pill--ok">Approved</span>;
  if (e.rejected_at) return <span className="pill pill--crit" title={e.reject_reason ?? ''}>Rejected</span>;
  return <span className="pill pill--warn">Pending</span>;
}

function MyTime() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [from, setFrom] = useState(weekStart(dubaiToday()));
  const to = addDays(from, 6);
  const [logFor, setLogFor] = useState<ProjectRow | null>(null);
  const [pick, setPick] = useState(false);
  const [edit, setEdit] = useState<TimeEntry | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const entries = useQuery({ queryKey: ['timesheets', 'mine', from], queryFn: async () => (await api.get<{ data: TimeEntry[] }>('/timesheets', { from, to })).data });
  const projects = useQuery({ queryKey: ['projects', 'mine-for-time'], queryFn: async () => (await api.get<{ data: ProjectRow[] }>('/projects', { view: 'mine', limit: 100 })).data });
  const reload = () => void qc.invalidateQueries({ queryKey: ['timesheets'] });
  const rows = entries.data ?? [];
  const total = rows.filter((r) => !r.rejected_at).reduce((s, r) => s + r.hours, 0);
  const byDay = Array.from({ length: 7 }, (_, i) => addDays(from, i)).map((d) => ({ d, h: rows.filter((r) => r.work_date === d && !r.rejected_at).reduce((s, r) => s + r.hours, 0) }));
  if (!user?.employeeId) return <Notice tone="warn">Your login is not linked to an employee record, so it cannot book time. Ask an administrator to link it.</Notice>;
  return (
    <>
      <div className="filters">
        <div className="row">
          <button type="button" className="btn btn--sm" onClick={() => setFrom(addDays(from, -7))}>‹ Previous week</button>
          <strong>{fmtDate(from)} – {fmtDate(to)}</strong>
          <button type="button" className="btn btn--sm" onClick={() => setFrom(addDays(from, 7))} disabled={addDays(from, 7) > dubaiToday()}>Next week ›</button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setFrom(weekStart(dubaiToday()))}>This week</button>
        </div>
        <button type="button" className="btn btn--primary right" onClick={() => setPick(true)}><PlusIcon /> Log time</button>
      </div>
      <div className="kpis">
        <Kpi label="This week" value={`${fmtDec(total, 1)} h`} sub={`${fmtDec(total / 8, 2)} days`} />
        {byDay.map(({ d, h }) => <Kpi key={d} label={new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })} value={h ? `${fmtDec(h, 1)} h` : '—'} sub={fmtDate(d)} />)}
      </div>
      <Panel title="Entries" count={rows.length} flush>
        {entries.isPending ? <LoadingState /> : rows.length === 0 ? <EmptyState title="No time this week" hint="Log time against the projects you work on; your PM approves it." /> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Date</th><th>Project</th><th>Work</th><th className="num">Hours</th><th>Status</th><th /></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{fmtDate(r.work_date)}</td>
                    <td className="wrap"><Link to={`/projects/${r.project_id}`} className="id">{r.project_no}</Link><span className="sub">{r.project_name}{r.task_no ? ` · ${r.task_no}` : ''}</span></td>
                    <td className="wrap">{r.notes}{r.rejected_at ? <span className="sub diff-down">Rejected: {r.reject_reason}</span> : null}</td>
                    <td className="num">{fmtDec(r.hours, 2)}</td>
                    <td><Status e={r} /></td>
                    <td>{!r.approved_at ? <button type="button" className="btn btn--sm btn--ghost" onClick={() => setEdit(r)}>Edit</button> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {pick ? (
        <FormDialog title="Which project?" submitLabel="Continue" onClose={() => setPick(false)} disabled={!logFor} onSubmit={async () => undefined}>
          {(projects.data ?? []).length === 0 ? <p className="muted">You are not on any active project. Ask the project manager to add you to the team.</p> : (
            <Field label="Project">{(p) => (
              <select {...p} className="select" value={logFor?.id ?? ''} onChange={(e) => setLogFor((projects.data ?? []).find((x) => x.id === e.target.value) ?? null)}>
                <option value="">Choose…</option>
                {(projects.data ?? []).map((x) => <option key={x.id} value={x.id}>{x.project_no} · {x.name}</option>)}
              </select>
            )}</Field>
          )}
        </FormDialog>
      ) : null}
      {!pick && logFor ? <ProjectLog project={logFor} onClose={() => setLogFor(null)} onDone={() => { toast.push('ok', 'Time logged.'); reload(); }} /> : null}
      {edit ? (
        <EditEntry e={edit} onClose={() => setEdit(null)} onDone={(msg) => { toast.push('ok', msg); reload(); }} onError={setErr} />
      ) : null}
      {err ? <MessageDialog title="That could not be done" message={err} onClose={() => setErr(null)} /> : null}
    </>
  );
}

/** Loads the chosen project's tasks, then shows the shared Log time dialog. */
function ProjectLog({ project, onClose, onDone }: { project: ProjectRow; onClose: () => void; onDone: () => void }) {
  const d = useQuery({ queryKey: ['project', project.id], queryFn: async () => (await api.get<{ data: { tasks: { id: string; task_no: string; name: string; status: string }[] } }>(`/projects/${project.id}`)).data });
  if (d.isPending) return null;
  return <LogTime projectId={project.id} tasks={(d.data?.tasks ?? []).filter((t) => !['Completed', 'Cancelled'].includes(t.status))} onClose={onClose} onDone={onDone} />;
}

function EditEntry({ e, onClose, onDone, onError }: { e: TimeEntry; onClose: () => void; onDone: (m: string) => void; onError: (m: string) => void }) {
  const [hours, setHours] = useState(String(e.hours));
  const [notes, setNotes] = useState(e.notes ?? '');
  return (
    <FormDialog title={`Time on ${fmtDate(e.work_date)}`} submitLabel="Save" onClose={onClose} disabled={!(Number(hours) > 0)}
      extraFooter={<button type="button" className="btn btn--ghost" onClick={async () => {
        try { await api.patch(`/timesheets/${e.id}`, { withdraw: true }); onDone('Entry withdrawn.'); onClose(); } catch (x) { onError(errorMessage(x)); }
      }}>Withdraw entry</button>}
      onSubmit={async () => { await api.patch(`/timesheets/${e.id}`, { hours: Number(hours), notes: notes.trim() || null }); onDone(e.rejected_at ? 'Corrected and sent back for approval.' : 'Entry saved.'); }}>
      {e.rejected_at ? <Notice tone="crit" title="Rejected">{e.reject_reason}</Notice> : null}
      <p><strong>{e.project_no}</strong> {e.project_name}</p>
      <Field label="Hours">{(p) => <input {...p} className="input" type="number" min={0.25} max={24} step={0.25} value={hours} onChange={(x) => setHours(x.target.value)} />}</Field>
      <Field label="What you did">{(p) => <textarea {...p} className="textarea" rows={3} value={notes} onChange={(x) => setNotes(x.target.value)} />}</Field>
    </FormDialog>
  );
}

function ToApprove() {
  const qc = useQueryClient();
  const toast = useToast();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [rejecting, setRejecting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['timesheets', 'pending'], queryFn: async () => (await api.get<{ data: TimeEntry[] }>('/timesheets', { pending: 'true' })).data });
  const rows = q.data ?? [];
  const decide = async (decision: 'approve' | 'reject', reason?: string) => {
    try {
      const r = await api.post<{ data: { count: number } }>('/timesheets/decide', { ids: [...sel], decision, reason });
      toast.push('ok', `${r.data.count} entr${r.data.count === 1 ? 'y' : 'ies'} ${decision === 'approve' ? 'approved' : 'rejected'}.`);
      setSel(new Set()); void qc.invalidateQueries({ queryKey: ['timesheets'] }); void qc.invalidateQueries({ queryKey: ['project'] });
    } catch (e) { setErr(errorMessage(e)); }
  };
  const all = rows.length > 0 && sel.size === rows.length;
  return (
    <>
      <Panel title="Waiting for your approval" count={rows.length} flush
        actions={<span className="row">
          <button type="button" className="btn btn--sm" disabled={!sel.size} onClick={() => setRejecting(true)}>Reject</button>
          <button type="button" className="btn btn--sm btn--primary" disabled={!sel.size} onClick={() => void decide('approve')}>Approve {sel.size || ''}</button>
        </span>}>
        {q.isPending ? <LoadingState /> : rows.length === 0 ? <EmptyState title="Nothing to approve" hint="Time your team logs on projects you manage appears here." /> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th><input type="checkbox" aria-label="Select all" checked={all} onChange={(e) => setSel(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())} /></th>
                <th>Date</th><th>Who</th><th>Project</th><th>Work</th><th className="num">Hours</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td><input type="checkbox" aria-label={`Select ${r.full_name} ${r.work_date}`} checked={sel.has(r.id)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setSel(n); }} /></td>
                    <td className="nowrap">{fmtDate(r.work_date)}</td>
                    <td>{r.full_name}</td>
                    <td className="wrap"><Link to={`/projects/${r.project_id}`} className="id">{r.project_no}</Link><span className="sub">{r.task_no ?? ''}</span></td>
                    <td className="wrap">{r.notes}<span className="sub">{r.is_billable ? 'billable' : 'non-billable'}{r.mode ? ` · ${r.mode}` : ''}</span></td>
                    <td className="num">{fmtDec(r.hours, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {rejecting ? <RejectDialog n={sel.size} onClose={() => setRejecting(false)} onSubmit={(reason) => decide('reject', reason)} /> : null}
      {err ? <MessageDialog title="That could not be done" message={err} onClose={() => setErr(null)} /> : null}
    </>
  );
}

function RejectDialog({ n, onClose, onSubmit }: { n: number; onClose: () => void; onSubmit: (r: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  return (
    <FormDialog title={`Reject ${n} entr${n === 1 ? 'y' : 'ies'}`} submitLabel="Reject" danger onClose={onClose} disabled={reason.trim().length < 3} onSubmit={() => onSubmit(reason.trim())}>
      <Field label="What to correct" required hint="The engineer sees this and can fix and resubmit.">{(p) => <textarea {...p} className="textarea" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
    </FormDialog>
  );
}

export default function Timesheets() {
  const canApprove = useCan('projects.approve');
  const [tab, setTab] = useState<'mine' | 'approve'>('mine');
  return (
    <>
      <PageHead title="Timesheets" sub="Your time on projects, week by week. Approved time is final; a project manager approves it." />
      {canApprove ? (
        <div className="seg" role="group" aria-label="Timesheet view" style={{ marginBottom: 12 }}>
          <button type="button" aria-pressed={tab === 'mine'} onClick={() => setTab('mine')}>My time</button>
          <button type="button" aria-pressed={tab === 'approve'} onClick={() => setTab('approve')}>To approve</button>
        </div>
      ) : null}
      {tab === 'mine' ? <MyTime /> : <ToApprove />}
    </>
  );
}
