import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useAuth, useCan } from '../lib/auth';
import { dubaiToday, fmtDate, fmtDateTime, fmtDec, fmtMoney, fmtPct } from '../lib/format';
import { useBootstrap, useEmployees, usePagedList } from '../lib/hooks';
import type { ProjectDetail, ProjectRow, ProjectSummary, ProjectTask } from '../lib/order-types';

interface Openable { id: string; gt_number: string | null; po_ref: string; customer_po_number: string; customer_name: string; enquiry_title: string; enquiry_no: string; sbu_code: string | null; project_count: number }
import { PROJECT_STATUS_LABEL, TASK_STATUS_LABEL } from '../lib/order-types';
import { FormDialog, MessageDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { Progress, RagDot, ServicePill } from '../components/ServiceBits';
import { DataView, EmptyState, ErrorState, Field, Kpi, LoadingState, MoreButton, Notice, PageHead, Panel, PlusIcon } from '../components/ui';

const MOVES: Record<string, string[]> = {
  Created: ['Planning', 'ReadyToStart', 'InProgress', 'Cancelled'],
  Planning: ['ReadyToStart', 'InProgress', 'OnHold', 'Cancelled'],
  ReadyToStart: ['InProgress', 'OnHold', 'Cancelled'],
  InProgress: ['OnHold', 'Delayed', 'ReadyForSignoff', 'Cancelled'],
  OnHold: ['InProgress', 'Delayed', 'Cancelled'],
  Delayed: ['InProgress', 'OnHold', 'ReadyForSignoff', 'Cancelled'],
  ReadyForSignoff: ['InProgress', 'Cancelled'],
  SignedOff: ['Completed'],
};

/* ───────────────────────── open a project ───────────────────────── */

interface MsIn { name: string; dueDate: string; billing: boolean; pct: string }

function NewProject({ presetPoId, onClose, onDone }: { presetPoId?: string | null; onClose: () => void; onDone: (id: string) => void }) {
  const { user } = useAuth();
  const employees = useEmployees();
  const boot = useBootstrap();
  const orders = useQuery({
    queryKey: ['projects', 'openable'],
    queryFn: async () => (await api.get<{ data: Openable[] }>('/projects/openable')).data,
  });
  const [poId, setPoId] = useState(presetPoId ?? '');
  const po = (orders.data ?? []).find((o) => o.id === poId);
  const [name, setName] = useState('');
  const [pm, setPm] = useState(user?.employeeId ?? '');
  const [sbuId, setSbuId] = useState('');
  const [start, setStart] = useState(dubaiToday());
  const [end, setEnd] = useState('');
  const [days, setDays] = useState('');
  const [ms, setMs] = useState<MsIn[]>([{ name: 'Kick-off', dueDate: '', billing: false, pct: '' }]);
  useEffect(() => { if (po && !name) setName(po.enquiry_title); }, [po, name]);
  const billingTotal = ms.filter((m) => m.billing).reduce((s, m) => s + (Number(m.pct) || 0), 0);
  const bad = !!end && end < start;
  return (
    <FormDialog title="Open a project" submitLabel="Open project" wide onClose={onClose}
      disabled={!poId || !pm || !end || bad || !(Number(days) > 0) || billingTotal > 100}
      onSubmit={async () => {
        const r = await api.post<{ data: ProjectRow }>('/projects', {
          customerPoId: poId, name: name.trim() || undefined, sbuId: sbuId || null, projectManagerId: pm, startDate: start, endDate: end,
          agreedDays: Number(days),
          milestones: ms.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), dueDate: m.dueDate || null, isBillingMilestone: m.billing,
            billingPct: m.billing ? Number(m.pct) || 0 : null })),
        });
        onDone(r.data.id);
      }}>
      <Field label="Approved order" required>
        {(p) => (
          <select {...p} className="select" value={poId} onChange={(e) => setPoId(e.target.value)}>
            <option value="">Choose…</option>
            {(orders.data ?? []).map((o) => <option key={o.id} value={o.id}>{o.gt_number} · {o.customer_name} · {o.enquiry_title}{o.sbu_code ? ` · ${o.sbu_code}` : ''}{o.project_count ? ` (has ${o.project_count} project)` : ''}</option>)}
          </select>
        )}
      </Field>
      {po?.project_count ? <Notice tone="warn">This order already has a project. Open a second only if the work is genuinely separate (another SBU, another site).</Notice> : null}
      <div className="form-grid">
        <Field label="Project name">{(p) => <input {...p} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Project manager" required>{(p) => <select {...p} className="select" value={pm} onChange={(e) => setPm(e.target.value)}><option value="">Choose…</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
        <Field label="SBU" hint="Defaults to the enquiry's SBU.">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}><option value="">From the enquiry</option>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}</select>}</Field>
      </div>
      <div className="form-grid">
        <Field label="Start" required>{(p) => <input {...p} className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} />}</Field>
        <Field label="End" required error={bad ? 'Ends before it starts.' : null}>{(p) => <input {...p} className="input" type="date" value={end} onChange={(e) => setEnd(e.target.value)} />}</Field>
        <Field label="Agreed days" required hint="Engineer-days sold; timesheets count against it.">{(p) => <input {...p} className="input" type="number" min={0.5} step={0.5} value={days} onChange={(e) => setDays(e.target.value)} />}</Field>
      </div>
      <fieldset className="stack" style={{ border: 0, padding: 0 }}>
        <legend className="label">Milestones</legend>
        {ms.map((m, i) => (
          <div key={i} className="form-grid">
            <input className="input" aria-label={`Milestone ${i + 1} name`} value={m.name} placeholder="Name" onChange={(e) => setMs(ms.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            <input className="input" aria-label={`Milestone ${i + 1} due`} type="date" value={m.dueDate} onChange={(e) => setMs(ms.map((x, j) => (j === i ? { ...x, dueDate: e.target.value } : x)))} />
            <label><input type="checkbox" checked={m.billing} onChange={(e) => setMs(ms.map((x, j) => (j === i ? { ...x, billing: e.target.checked } : x)))} /> Bills</label>
            <input className="input" aria-label={`Milestone ${i + 1} billing %`} type="number" min={0} max={100} placeholder="% of order" disabled={!m.billing} value={m.pct} onChange={(e) => setMs(ms.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))} />
          </div>
        ))}
        <div className="row">
          <button type="button" className="btn btn--sm" onClick={() => setMs([...ms, { name: '', dueDate: '', billing: false, pct: '' }])}><PlusIcon /> Milestone</button>
          <span className={billingTotal > 100 ? 'diff-down' : 'muted'}>Billing milestones: {billingTotal}% of the order</span>
        </div>
      </fieldset>
    </FormDialog>
  );
}

/* ───────────────────────── detail ───────────────────────── */

function TaskDialog({ p, task, onClose, onDone }: { p: ProjectDetail; task?: ProjectTask; onClose: () => void; onDone: () => void }) {
  const employees = useEmployees();
  const [name, setName] = useState(task?.name ?? '');
  const [assignee, setAssignee] = useState(task?.assigned_to ?? '');
  const [milestone, setMilestone] = useState(task?.milestone_id ?? '');
  const [start, setStart] = useState(task?.start_date ?? '');
  const [due, setDue] = useState(task?.due_date ?? '');
  const [est, setEst] = useState(task?.estimated_days != null ? String(task.estimated_days) : '');
  const [weight, setWeight] = useState(String(task?.weight ?? 1));
  const [priority, setPriority] = useState(task?.priority ?? '');
  return (
    <FormDialog title={task ? `Edit ${task.task_no}` : 'New task'} submitLabel={task ? 'Save task' : 'Add task'} onClose={onClose} disabled={!name.trim()}
      onSubmit={async () => {
        const body = { name: name.trim(), assignedTo: assignee || null, milestoneId: milestone || null, startDate: start || null, dueDate: due || null,
          estimatedDays: est ? Number(est) : null, weight: Number(weight) || 1, priority: priority || null };
        if (task) await api.patch(`/project-tasks/${task.id}`, body); else await api.post(`/projects/${p.id}/tasks`, body);
        onDone();
      }}>
      <Field label="Task" required>{(f) => <input {...f} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Assignee" hint="Joins the team automatically.">{(f) => <select {...f} className="select" value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">Unassigned</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
        <Field label="Milestone">{(f) => <select {...f} className="select" value={milestone} onChange={(e) => setMilestone(e.target.value)}><option value="">None</option>{p.milestones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>}</Field>
        <Field label="Priority">{(f) => <select {...f} className="select" value={priority} onChange={(e) => setPriority(e.target.value)}><option value="">—</option>{['Low', 'Medium', 'High', 'Critical'].map((x) => <option key={x}>{x}</option>)}</select>}</Field>
      </div>
      <div className="form-grid">
        <Field label="Start">{(f) => <input {...f} className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} />}</Field>
        <Field label="Due">{(f) => <input {...f} className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />}</Field>
        <Field label="Estimate (days)">{(f) => <input {...f} className="input" type="number" min={0} step={0.5} value={est} onChange={(e) => setEst(e.target.value)} />}</Field>
        <Field label="Weight" hint="For % complete.">{(f) => <input {...f} className="input" type="number" min={0.1} step={0.5} value={weight} onChange={(e) => setWeight(e.target.value)} />}</Field>
      </div>
    </FormDialog>
  );
}

export function LogTime({ projectId, tasks, onClose, onDone }: { projectId: string; tasks: { id: string; task_no: string; name: string }[]; onClose: () => void; onDone: () => void }) {
  const [date, setDate] = useState(dubaiToday());
  const [hours, setHours] = useState('');
  const [taskId, setTaskId] = useState('');
  const [billable, setBillable] = useState(true);
  const [mode, setMode] = useState('Remote');
  const [notes, setNotes] = useState('');
  return (
    <FormDialog title="Log time" submitLabel="Log time" onClose={onClose} disabled={!(Number(hours) > 0) || Number(hours) > 24 || !notes.trim()}
      onSubmit={async () => { await api.post('/timesheets', { projectId, taskId: taskId || null, workDate: date, hours: Number(hours), isBillable: billable, mode, notes: notes.trim() }); onDone(); }}>
      <div className="form-grid">
        <Field label="Date">{(f) => <input {...f} className="input" type="date" value={date} max={dubaiToday()} onChange={(e) => setDate(e.target.value)} />}</Field>
        <Field label="Hours" required hint="8 hours = 1 day.">{(f) => <input {...f} className="input" type="number" min={0.25} max={24} step={0.25} value={hours} onChange={(e) => setHours(e.target.value)} />}</Field>
        <Field label="Where">{(f) => <select {...f} className="select" value={mode} onChange={(e) => setMode(e.target.value)}>{['Remote', 'Onsite', 'Hybrid'].map((x) => <option key={x}>{x}</option>)}</select>}</Field>
      </div>
      <Field label="Task">{(f) => <select {...f} className="select" value={taskId} onChange={(e) => setTaskId(e.target.value)}><option value="">The project generally</option>{tasks.map((t) => <option key={t.id} value={t.id}>{t.task_no} · {t.name}</option>)}</select>}</Field>
      <label><input type="checkbox" checked={billable} onChange={(e) => setBillable(e.target.checked)} /> Billable</label>
      <Field label="What you did" required>{(f) => <textarea {...f} className="textarea" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
    </FormDialog>
  );
}

type Dlg = null | 'task' | { task: ProjectTask } | 'time' | 'member' | 'milestone' | 'update' | 'signoff' | 'override' | 'baseline' | { move: string };

export function ProjectDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const employees = useEmployees();
  const [dlg, setDlg] = useState<Dlg>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['project', id], queryFn: async () => (await api.get<{ data: ProjectDetail }>(`/projects/${id}`)).data });
  const reload = () => { void qc.invalidateQueries({ queryKey: ['project', id] }); void qc.invalidateQueries({ queryKey: ['projects'] }); };
  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); toast.push('ok', msg); reload(); } catch (e) { setBlocked(errorMessage(e)); } };
  return (
    <DataView query={query} label="Loading the project">
      {(p) => {
        const moves = p.can.edit ? (MOVES[p.status] ?? []) : [];
        const used = p.agreed_days ? Math.round((p.consumed_days / p.agreed_days) * 100) : null;
        const myTasks = p.tasks.filter((t) => t.assigned_to === user?.employeeId);
        return (
          <>
            <PageHead
              crumbs={<><Link to="/projects">Projects</Link> / <span className="mono">{p.project_no}</span></>}
              title={p.name}
              sub={<><ServicePill value={p.status} /> <RagDot rag={p.rag_status} /> · {p.customer_name} · <Link to={`/orders/${p.customer_po_id}`} className="mono">{p.opr_number ?? p.po_ref}</Link>{p.sbu_code ? ` · ${p.sbu_code}` : ''}</>}
              actions={<>
                {p.can.logTime ? <button type="button" className="btn btn--primary" onClick={() => setDlg('time')}>Log time</button> : null}
                {p.can.edit ? <button type="button" className="btn" onClick={() => setDlg('update')}>Post update</button> : null}
                {p.can.signoff && !p.signoff ? <button type="button" className="btn" onClick={() => setDlg('signoff')}>Record sign-off</button> : null}
                {p.can.override ? <button type="button" className="btn btn--ghost" onClick={() => setDlg('override')}>Close without sign-off</button> : null}
                {moves.length ? (
                  <select className="select" value="" aria-label="Move project to" style={{ width: 'auto' }} onChange={(e) => e.target.value && setDlg({ move: e.target.value })}>
                    <option value="">Move to…</option>
                    {moves.map((s) => <option key={s} value={s}>{PROJECT_STATUS_LABEL[s]}</option>)}
                  </select>
                ) : null}
              </>}
            />
            {p.closure_override_id ? <Notice tone="warn">Closed without the customer's sign-off, by override. The reason is in the history.</Notice> : null}
            <div className="kpis">
              <Kpi label="Progress" value={<Progress pct={p.pct_complete} />} sub={`${p.tasks.filter((t) => t.status === 'Completed').length} of ${p.tasks.filter((t) => t.status !== 'Cancelled').length} tasks done`} />
              <Kpi label="Days" value={`${fmtDec(p.consumed_days, 1)} / ${fmtDec(p.agreed_days, 1)}`} sub={used != null ? <span className={used > 100 ? 'diff-down' : undefined}>{used}% of agreed{p.pending_days ? ` · ${fmtDec(p.pending_days, 1)} unapproved` : ''}</span> : undefined} />
              <Kpi label="Planned end" value={p.planned_end ? fmtDate(p.planned_end) : '—'} sub={p.overdue ? <span className="diff-down">overdue</span> : `baseline v${p.baseline_version ?? 1}`} />
              <Kpi label="Next milestone" value={p.next_milestone?.name ?? '—'} sub={p.next_milestone?.due_date ? fmtDate(p.next_milestone.due_date) : undefined} />
              <Kpi label="Order" value={fmtMoney(p.order_value, p.currency, true)} sub={p.booked_margin_pct != null ? `${fmtPct(p.booked_margin_pct)} booked margin` : p.customer_po_number} />
              <Kpi label="Project manager" value={p.project_manager_name ?? '—'} sub={p.account_manager_name ? `AM ${p.account_manager_name}` : undefined} />
            </div>

            <div className="split split--wide">
              <div className="stack">
                {myTasks.length && !p.can.edit ? <Notice tone="info">You have {myTasks.length} task{myTasks.length > 1 ? 's' : ''} here. Update progress from the task list and log your time against them.</Notice> : null}
                <Panel title="Tasks" count={p.tasks.length} flush actions={p.can.edit ? <button type="button" className="btn btn--sm" onClick={() => setDlg('task')}><PlusIcon /> Task</button> : null}>
                  {p.tasks.length === 0 ? <EmptyState title="No tasks yet" hint="Break the scope into tasks and assign them; progress is weighted from them." /> : (
                    <div className="table-wrap">
                      <table className="t">
                        <thead><tr><th>Task</th><th>Assignee</th><th>Due</th><th className="num">Days</th><th>Progress</th><th>Status</th>{p.can.edit ? <th /> : null}</tr></thead>
                        <tbody>
                          {p.tasks.map((t) => {
                            const mine = t.assigned_to === user?.employeeId;
                            const canUpdate = (p.can.edit || mine) && !['Completed', 'Cancelled'].includes(p.status);
                            return (
                              <tr key={t.id}>
                                <td className="wrap"><span className="mono">{t.task_no}</span> {t.name}{t.milestone_id ? <span className="sub">{p.milestones.find((m) => m.id === t.milestone_id)?.name}</span> : null}</td>
                                <td>{t.assignee_name ?? <span className="muted">—</span>}</td>
                                <td className="nowrap">{t.due_date ? <span className={t.overdue ? 'diff-down' : undefined}>{fmtDate(t.due_date)}</span> : <span className="muted">—</span>}</td>
                                <td className="num">{fmtDec(t.consumed_days, 1)}{t.estimated_days != null ? ` / ${fmtDec(t.estimated_days, 1)}` : ''}</td>
                                <td>
                                  {canUpdate ? (
                                    <select className="select" aria-label={`${t.task_no} progress`} value={String(Math.round(t.pct_complete / 25) * 25)}
                                      onChange={(e) => void act(() => api.patch(`/project-tasks/${t.id}`, { pctComplete: Number(e.target.value) }), 'Progress updated.')}>
                                      {[0, 25, 50, 75, 100].map((v) => <option key={v} value={v}>{v}%</option>)}
                                    </select>
                                  ) : <Progress pct={t.pct_complete} />}
                                </td>
                                <td>
                                  {canUpdate ? (
                                    <select className="select" aria-label={`${t.task_no} status`} value={t.status}
                                      onChange={(e) => void act(() => api.patch(`/project-tasks/${t.id}`, { status: e.target.value }), 'Task updated.')}>
                                      {Object.entries(TASK_STATUS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                                    </select>
                                  ) : <ServicePill value={t.status} />}
                                </td>
                                {p.can.edit ? <td><button type="button" className="btn btn--sm btn--ghost" onClick={() => setDlg({ task: t })}>Edit</button></td> : null}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Panel>

                <Panel title="Milestones" count={p.milestones.length} flush actions={p.can.edit ? <button type="button" className="btn btn--sm" onClick={() => setDlg('milestone')}><PlusIcon /> Milestone</button> : null}>
                  {p.milestones.length === 0 ? <EmptyState title="No milestones" /> : (
                    <table className="t">
                      <thead><tr><th>Milestone</th><th>Due</th><th>Billing</th><th className="num">Tasks</th><th>Reached</th></tr></thead>
                      <tbody>
                        {p.milestones.map((m) => (
                          <tr key={m.id}>
                            <td className="wrap">{m.name}{m.description ? <span className="sub">{m.description}</span> : null}</td>
                            <td>{m.due_date ? fmtDate(m.due_date) : <span className="muted">—</span>}</td>
                            <td>{m.is_billing_milestone ? <span className="chip chip--accent">{fmtDec(m.billing_pct, 0)}% of order</span> : <span className="muted">—</span>}</td>
                            <td className="num">{m.done_count} / {m.task_count}</td>
                            <td>
                              {p.can.edit ? (
                                <label><input type="checkbox" checked={!!m.completed_date}
                                  onChange={(e) => void act(() => api.patch(`/milestones/${m.id}`, { completed: e.target.checked }), e.target.checked ? 'Milestone reached.' : 'Milestone reopened.')} />
                                  {' '}{m.completed_date ? fmtDate(m.completed_date) : 'No'}</label>
                              ) : m.completed_date ? fmtDate(m.completed_date) : <span className="muted">No</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </Panel>

                <Panel title="Time booked" count={p.recentTime.length} flush>
                  {p.recentTime.length === 0 ? <EmptyState title="No time booked" hint="Timesheets are the only source of consumed days." /> : (
                    <div className="table-wrap">
                      <table className="t">
                        <thead><tr><th>Date</th><th>Who</th><th>Work</th><th className="num">Hours</th><th>Status</th></tr></thead>
                        <tbody>
                          {p.recentTime.map((r) => (
                            <tr key={r.id}>
                              <td className="nowrap">{fmtDate(r.work_date)}</td>
                              <td>{r.full_name}</td>
                              <td className="wrap">{r.notes}<span className="sub">{[r.task_no, r.is_billable ? 'billable' : 'non-billable'].filter(Boolean).join(' · ')}</span></td>
                              <td className="num">{fmtDec(r.hours, 2)}</td>
                              <td>{r.approved_at ? <span className="pill pill--ok">Approved</span> : r.rejected_at ? <span className="pill pill--crit" title={r.reject_reason ?? ''}>Rejected</span> : <span className="pill pill--warn">Pending</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Panel>
              </div>

              <div className="stack">
                <Panel title="Team" count={p.team.length} actions={p.can.edit ? <button type="button" className="btn btn--sm" onClick={() => setDlg('member')}><PlusIcon /> Add</button> : null}>
                  <ul className="plain">
                    {p.team.map((m) => (
                      <li key={m.id}>
                        <strong>{m.full_name}</strong> <span className="muted">{m.role_name ?? ''}</span>
                        <span className="mono">{fmtDec(m.consumed_days, 1)}{m.allocated_days != null ? ` / ${fmtDec(m.allocated_days, 1)}` : ''} d</span>
                        {p.can.edit && m.employee_id !== p.project_manager_id ? (
                          <button type="button" className="linklike" onClick={() => void act(() => api.del(`/project-resources/${m.id}`), 'Removed from the team.')}>remove</button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Panel>
                <Panel title="Updates" count={p.updates.length}>
                  {p.updates.length === 0 ? <p className="muted">No status updates yet. Post one weekly so the customer view and the dashboard stay honest.</p> : (
                    <ul className="timeline">
                      {p.updates.map((u) => (
                        <li key={u.id} className="timeline__item">
                          <div className="timeline__head"><span className="mono">{fmtDateTime(u.created_at)}</span> · {u.created_by_name} <RagDot rag={u.rag_status} /></div>
                          <div className="prewrap">{u.summary}</div>
                          {u.risks ? <div className="muted prewrap">Risks: {u.risks}</div> : null}
                          {u.next_steps ? <div className="muted prewrap">Next: {u.next_steps}</div> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>
                <Panel title="Plan">
                  <dl className="kv">
                    <dt>Baseline</dt><dd>{p.planned_start ? fmtDate(p.planned_start) : '—'} – {p.planned_end ? fmtDate(p.planned_end) : '—'} · {fmtDec(p.agreed_days, 1)} days
                      {p.can.edit ? <> <button type="button" className="linklike" onClick={() => setDlg('baseline')}>re-baseline</button></> : null}</dd>
                    {p.baselines.length > 1 ? <><dt>Earlier</dt><dd>{p.baselines.filter((b) => !b.is_current).map((b) => `v${b.version_no}: to ${fmtDate(b.end_date)}, ${fmtDec(b.agreed_days, 1)} d`).join(' · ')}</dd></> : null}
                    <dt>Actual</dt><dd>{p.actual_start_date ? fmtDate(p.actual_start_date) : 'not started'}{p.actual_end_date ? ` – ${fmtDate(p.actual_end_date)}` : ''}</dd>
                    {p.signoff ? <><dt>Sign-off</dt><dd>{fmtDate(p.signoff.signoff_date)} by {p.signoff.signed_by_name}<span className="sub">recorded by {p.signoff.recorded_by_name}</span></dd></> : null}
                  </dl>
                </Panel>
                {p.sow ? <Panel title={`Scope v${p.sow.version_no}`}><p className="prewrap">{p.sow.scope}</p></Panel> : null}
                <Panel title="History" count={p.history.length}>
                  <ul className="timeline">
                    {p.history.map((h) => (
                      <li key={h.id} className="timeline__item">
                        <div className="timeline__head"><span className="mono">{fmtDateTime(h.changed_at)}</span> · {h.changed_by_name ?? 'System'}</div>
                        <div>{h.from_status && h.from_status !== h.to_status ? <>{PROJECT_STATUS_LABEL[h.from_status]} → </> : null}<strong>{PROJECT_STATUS_LABEL[h.to_status]}</strong></div>
                        {h.remarks ? <div className="muted prewrap">{h.remarks}</div> : null}
                      </li>
                    ))}
                  </ul>
                </Panel>
              </div>
            </div>

            {dlg === 'task' ? <TaskDialog p={p} onClose={() => setDlg(null)} onDone={() => { toast.push('ok', 'Task added.'); reload(); }} /> : null}
            {dlg && typeof dlg === 'object' && 'task' in dlg ? <TaskDialog p={p} task={dlg.task} onClose={() => setDlg(null)} onDone={() => { toast.push('ok', 'Task saved.'); reload(); }} /> : null}
            {dlg === 'time' ? <LogTime projectId={p.id} tasks={p.tasks.filter((t) => !['Completed', 'Cancelled'].includes(t.status))} onClose={() => setDlg(null)} onDone={() => { toast.push('ok', 'Time logged. Your PM approves it.'); reload(); }} /> : null}
            {dlg === 'member' ? (
              <SimpleForm title="Add to the team" submit="Add" onClose={() => setDlg(null)}
                fields={[{ k: 'employeeId', label: 'Person', type: 'select', options: (employees.data ?? []).filter((e) => !p.team.some((t) => t.employee_id === e.id)).map((e) => [e.id, e.full_name]), required: true },
                  { k: 'roleName', label: 'Role', placeholder: 'Engineer, architect…' }, { k: 'allocatedDays', label: 'Allocated days', type: 'number' }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/resources`, { employeeId: v.employeeId, roleName: v.roleName || null, allocatedDays: v.allocatedDays ? Number(v.allocatedDays) : null }); toast.push('ok', 'Added to the team.'); reload(); }} />
            ) : null}
            {dlg === 'milestone' ? (
              <SimpleForm title="New milestone" submit="Add milestone" onClose={() => setDlg(null)}
                fields={[{ k: 'name', label: 'Name', required: true }, { k: 'dueDate', label: 'Due', type: 'date' }, { k: 'billingPct', label: 'Bills % of order (empty if it does not bill)', type: 'number' }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/milestones`, { name: v.name, dueDate: v.dueDate || null, isBillingMilestone: !!v.billingPct, billingPct: v.billingPct ? Number(v.billingPct) : null }); toast.push('ok', 'Milestone added.'); reload(); }} />
            ) : null}
            {dlg === 'update' ? (
              <SimpleForm title="Post a status update" submit="Post update" onClose={() => setDlg(null)}
                fields={[{ k: 'ragStatus', label: 'Health', type: 'select', options: [['Green', 'Green: on track'], ['Amber', 'Amber: at risk'], ['Red', 'Red: off track']], required: true, initial: p.rag_status },
                  { k: 'summary', label: 'Where it stands', type: 'textarea', required: true }, { k: 'risks', label: 'Risks and blockers', type: 'textarea' }, { k: 'nextSteps', label: 'Next steps', type: 'textarea' }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/updates`, { ragStatus: v.ragStatus, summary: v.summary, risks: v.risks || null, nextSteps: v.nextSteps || null }); toast.push('ok', 'Update posted.'); reload(); }} />
            ) : null}
            {dlg === 'signoff' ? (
              <SimpleForm title="Record the customer's sign-off" submit="Record sign-off" onClose={() => setDlg(null)}
                note="This is the gate to closing the project and to invoicing the services. Keep the signed document; attachments come with the documents module."
                fields={[{ k: 'signedByName', label: 'Signed by (name and role)', required: true }, { k: 'signoffDate', label: 'Date signed', type: 'date', required: true, initial: dubaiToday() }, { k: 'remarks', label: 'Remarks', type: 'textarea' }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/signoff`, { signedByName: v.signedByName, signoffDate: v.signoffDate, remarks: v.remarks || null }); toast.push('ok', 'Sign-off recorded.'); reload(); }} />
            ) : null}
            {dlg === 'override' ? (
              <SimpleForm title="Close without the customer's sign-off" submit="Close project" danger onClose={() => setDlg(null)}
                note="Only Siva or Chockas may do this, after consulting the SBU head. The reason is kept on the project for good."
                fields={[{ k: 'remarks', label: 'Why, and who was consulted', type: 'textarea', required: true, min: 10 }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/status`, { status: 'Completed', override: true, remarks: v.remarks }); toast.push('ok', 'Project closed by override.'); reload(); }} />
            ) : null}
            {dlg === 'baseline' ? (
              <SimpleForm title="Re-baseline" submit="Save new baseline" onClose={() => setDlg(null)}
                note="The old baseline is kept, so the slip stays visible."
                fields={[{ k: 'startDate', label: 'Start', type: 'date', required: true, initial: p.planned_start ?? '' }, { k: 'endDate', label: 'End', type: 'date', required: true, initial: p.planned_end ?? '' },
                  { k: 'agreedDays', label: 'Agreed days', type: 'number', required: true, initial: String(p.agreed_days ?? '') }, { k: 'reason', label: 'Why (change request, customer delay…)', type: 'textarea', required: true, min: 5 }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/baselines`, { startDate: v.startDate, endDate: v.endDate, agreedDays: Number(v.agreedDays), reason: v.reason }); toast.push('ok', 'New baseline saved.'); reload(); }} />
            ) : null}
            {dlg && typeof dlg === 'object' && 'move' in dlg ? (
              <SimpleForm title={`Move to ${PROJECT_STATUS_LABEL[dlg.move]}`} submit="Move" danger={dlg.move === 'Cancelled'} onClose={() => setDlg(null)}
                fields={[{ k: 'remarks', label: ['Cancelled', 'OnHold', 'Delayed'].includes(dlg.move) ? 'Why' : 'Remarks', type: 'textarea', required: ['Cancelled', 'OnHold', 'Delayed'].includes(dlg.move) }]}
                onSubmit={async (v) => { await api.post(`/projects/${p.id}/status`, { status: dlg.move, remarks: v.remarks || null }); toast.push('ok', `Moved to ${PROJECT_STATUS_LABEL[dlg.move]}.`); reload(); }} />
            ) : null}
            {blocked ? <MessageDialog title="That could not be done" message={blocked} onClose={() => setBlocked(null)} /> : null}
          </>
        );
      }}
    </DataView>
  );
}

interface SfField { k: string; label: string; type?: 'text' | 'number' | 'date' | 'textarea' | 'select'; options?: [string, string][]; required?: boolean; initial?: string; placeholder?: string; min?: number }
/** A small form for the one-to-four-field dialogs. */
function SimpleForm({ title, submit, fields, note, danger, onClose, onSubmit }: {
  title: string; submit: string; fields: SfField[]; note?: string; danger?: boolean; onClose: () => void; onSubmit: (v: Record<string, string>) => Promise<void>;
}) {
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.k, f.initial ?? ''])));
  const ok = fields.every((f) => !f.required || (v[f.k] ?? '').trim().length >= (f.min ?? 1));
  return (
    <FormDialog title={title} submitLabel={submit} danger={danger} onClose={onClose} disabled={!ok} onSubmit={() => onSubmit(v)}>
      {note ? <Notice tone={danger ? 'warn' : 'info'}>{note}</Notice> : null}
      {fields.map((f) => (
        <Field key={f.k} label={f.label} required={f.required}>
          {(p) => f.type === 'textarea' ? <textarea {...p} className="textarea" rows={3} value={v[f.k]} onChange={(e) => setV({ ...v, [f.k]: e.target.value })} />
            : f.type === 'select' ? <select {...p} className="select" value={v[f.k]} onChange={(e) => setV({ ...v, [f.k]: e.target.value })}><option value="">Choose…</option>{(f.options ?? []).map(([val, l]) => <option key={val} value={val}>{l}</option>)}</select>
            : <input {...p} className="input" type={f.type ?? 'text'} placeholder={f.placeholder} value={v[f.k]} onChange={(e) => setV({ ...v, [f.k]: e.target.value })} />}
        </Field>
      ))}
    </FormDialog>
  );
}

/* ───────────────────────── list ───────────────────────── */

export default function Projects() {
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') ?? 'active';
  const q = sp.get('q') ?? '';
  const newFor = sp.get('new');
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const canCreate = useCan('projects.create');
  const toast = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(!!newFor);
  const summary = useQuery({ queryKey: ['projects', 'summary'], queryFn: async () => (await api.get<{ data: ProjectSummary }>('/projects/summary')).data });
  const list = usePagedList<ProjectRow>(['projects'], '/projects', { view, q: q || undefined });
  const s = summary.data;
  const newBtn = canCreate ? <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}><PlusIcon /> Open project</button> : null;
  return (
    <>
      <PageHead title="Projects" sub="Delivery from an approved OPR to the customer's sign-off. Timesheets are the only source of consumed days." actions={newBtn} />
      <div className="kpis">
        <Kpi label="Active" value={String(s?.active ?? '—')} />
        <Kpi label="Red" value={String(s?.red ?? '—')} sub="off track" />
        <Kpi label="Past planned end" value={String(s?.overdue ?? '—')} />
        <Kpi label="Ready for sign-off" value={String(s?.awaiting_signoff ?? '—')} />
        <Kpi label="Orders without a project" value={String(s?.orders_without_project ?? '—')} sub="approved OPRs" />
      </div>
      <div className="filters">
        <div className="field">
          <span className="label" id="pv">Show</span>
          <div className="seg" role="group" aria-labelledby="pv">
            {[['active', 'Active'], ['mine', 'Mine'], ['closed', 'Closed'], ['all', 'All']].map(([k, l]) => (
              <button key={k} type="button" aria-pressed={view === k} onClick={() => set('view', k === 'active' ? '' : k)}>{l}</button>
            ))}
          </div>
        </div>
        <form className="field" style={{ minWidth: 280 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Project, customer or GT number" />
        </form>
      </div>
      <Panel title="Projects" count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? <EmptyState title="No projects here" hint="Open a project on an approved OPR." action={newBtn ?? undefined} />
          : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Project</th><th>Customer</th><th>PM</th><th>Progress</th><th className="num">Days</th><th>Planned end</th><th>Next milestone</th><th>Status</th></tr></thead>
                  <tbody>
                    {list.rows.map((r) => (
                      <tr key={r.id}>
                        <td className="wrap"><Link to={`/projects/${r.id}`} className="id">{r.project_no}</Link> <RagDot rag={r.rag_status} /><span className="sub">{r.name}</span></td>
                        <td className="wrap">{r.customer_name}<span className="sub mono">{r.opr_number ?? r.po_ref}{r.sbu_code ? ` · ${r.sbu_code}` : ''}</span></td>
                        <td>{r.project_manager_name ?? '—'}</td>
                        <td><Progress pct={r.pct_complete} />{r.overdue_tasks ? <span className="sub diff-down">{r.overdue_tasks} overdue task{r.overdue_tasks > 1 ? 's' : ''}</span> : null}</td>
                        <td className="num"><span className={r.agreed_days && r.consumed_days > r.agreed_days ? 'diff-down' : undefined}>{fmtDec(r.consumed_days, 1)} / {fmtDec(r.agreed_days, 1)}</span></td>
                        <td className="nowrap">{r.planned_end ? <span className={r.overdue ? 'diff-down' : undefined}>{fmtDate(r.planned_end)}</span> : '—'}</td>
                        <td className="wrap">{r.next_milestone ? <>{r.next_milestone.name}{r.next_milestone.due_date ? <span className="sub">{fmtDate(r.next_milestone.due_date)}</span> : null}</> : <span className="muted">—</span>}</td>
                        <td><ServicePill value={r.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>
      {adding ? <NewProject presetPoId={newFor} onClose={() => { setAdding(false); set('new', ''); }} onDone={(id) => {
        toast.push('ok', 'Project opened.'); void qc.invalidateQueries({ queryKey: ['projects'] });
        // After the dialog's own close (which clears ?new=), or that would navigate back to the list.
        setTimeout(() => navigate(`/projects/${id}`), 0);
      }} /> : null}
    </>
  );
}
