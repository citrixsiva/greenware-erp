import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan } from '../lib/auth';
import { fmtDate, fmtDateTime, fmtInt } from '../lib/format';
import { useBootstrap, useEmployees, usePagedList } from '../lib/hooks';
import type { Customer } from '../lib/types';
import type { Entitlement, TicketDetail, TicketMeta, TicketRow, TicketSummary } from '../lib/service-types';
import { CustomerPicker } from '../components/CustomerPicker';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { PriorityChip, ServicePill, TicketSlaPill } from '../components/ServiceBits';
import {
  EmptyState, ErrorState, Field, Kpi, LoadingState, MoreButton, Notice, PageHead, Panel, PlusIcon,
} from '../components/ui';

export function useTicketMeta() {
  return useQuery({
    queryKey: ['ticket-meta'],
    staleTime: 60 * 60 * 1000,
    queryFn: async () => (await api.get<{ data: TicketMeta }>('/tickets/meta')).data,
  });
}

/* ───────────────────────── New ticket ───────────────────────── */

/**
 * Raising a ticket starts with the customer, because everything else hangs off
 * what they are entitled to: their contacts, the contracts in force, the
 * licences they hold and anything already open. Picking a contract sets the
 * SLA; leaving it empty makes the ticket chargeable unless someone says not.
 */
export function NewTicket({ onClose, onDone, presetCustomer }: {
  onClose: () => void; onDone: (t: TicketDetail) => void; presetCustomer?: Customer | null;
}) {
  const meta = useTicketMeta();
  const boot = useBootstrap();
  const employees = useEmployees();
  const [customer, setCustomer] = useState<Customer | null>(presetCustomer ?? null);
  const ent = useQuery({
    queryKey: ['entitlement', customer?.id],
    enabled: !!customer,
    queryFn: async () => (await api.get<{ data: Entitlement }>(`/customers/${customer!.id}/service-entitlement`)).data,
  });

  const [contactId, setContactId] = useState('');
  const [requesterName, setRequesterName] = useState('');
  const [requesterPhone, setRequesterPhone] = useState('');
  const [requesterEmail, setRequesterEmail] = useState('');
  const [contractId, setContractId] = useState('');
  const [licenceId, setLicenceId] = useState('');
  const [sbuId, setSbuId] = useState('');
  const [ticketType, setTicketType] = useState('Incident');
  const [source, setSource] = useState('Email');
  const [category, setCategory] = useState('Software');
  const [impact, setImpact] = useState('Single user');
  const [urgency, setUrgency] = useState('Medium');
  const [priority, setPriority] = useState('');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [engineerId, setEngineerId] = useState('');

  // Default the contract to the one in force, when there is exactly one.
  useEffect(() => {
    const inForce = ent.data?.contracts.filter((c) => c.in_force) ?? [];
    if (inForce.length === 1) setContractId(inForce[0].id);
    else setContractId('');
    setLicenceId(''); setContactId('');
  }, [ent.data]);

  const licence = ent.data?.licences.find((l) => l.id === licenceId);
  const inForce = ent.data?.contracts.filter((c) => c.in_force) ?? [];
  const noContract = !!customer && ent.isSuccess && !contractId;
  const ready = customer && sbuId && subject.trim() && description.trim();

  return (
    <FormDialog
      title="New ticket"
      submitLabel="Raise ticket"
      wide
      onClose={onClose}
      disabled={!ready}
      onSubmit={async () => {
        const res = await api.post<{ data: TicketDetail }>('/tickets', {
          customerId: customer!.id,
          contactId: contactId || null,
          requesterName: contactId ? null : requesterName.trim() || null,
          requesterPhone: contactId ? null : requesterPhone.trim() || null,
          requesterEmail: contactId ? null : requesterEmail.trim() || null,
          contractId: contractId || null,
          licenceId: licenceId || null,
          manufacturerId: licence?.manufacturer_id ?? null,
          productId: licence?.product_id ?? null,
          sbuId,
          ticketType, source, category, impact, urgency,
          priority: priority || undefined,
          subject: subject.trim(),
          description: description.trim(),
          primaryEngineerId: engineerId || null,
        });
        onDone(res.data);
      }}
    >
      <CustomerPicker value={customer} onChange={setCustomer} required path="/service/customers" />

      {customer && ent.data?.openTickets.length ? (
        <Notice tone="info" title={`${ent.data.openTickets.length} open ticket${ent.data.openTickets.length === 1 ? '' : 's'} for this customer.`}>
          {ent.data.openTickets.slice(0, 3).map((t) => `${t.ticket_no} ${t.subject}`).join(' · ')} — check it is not the same issue.
        </Notice>
      ) : null}

      {customer ? (
        <>
          <div className="form-grid">
            <Field label="Caller" hint="A saved contact, or type the caller's details.">
              {(p) => (
                <select {...p} className="select" value={contactId} onChange={(e) => setContactId(e.target.value)}>
                  <option value="">Someone else…</option>
                  {(ent.data?.contacts ?? []).map((c) => <option key={c.id} value={c.id}>{c.full_name}{c.designation ? ` · ${c.designation}` : ''}</option>)}
                </select>
              )}
            </Field>
            {!contactId ? (
              <>
                <Field label="Caller name">{(p) => <input {...p} className="input" value={requesterName} onChange={(e) => setRequesterName(e.target.value)} />}</Field>
                <Field label="Phone">{(p) => <input {...p} className="input" value={requesterPhone} onChange={(e) => setRequesterPhone(e.target.value)} />}</Field>
                <Field label="Email">{(p) => <input {...p} className="input" type="email" value={requesterEmail} onChange={(e) => setRequesterEmail(e.target.value)} />}</Field>
              </>
            ) : null}
          </div>

          <div className="form-grid">
            <Field label="Contract" hint={inForce.length ? 'Sets the SLA this ticket runs on.' : 'No contract in force.'}>
              {(p) => (
                <select {...p} className="select" value={contractId} onChange={(e) => setContractId(e.target.value)}>
                  <option value="">None — chargeable</option>
                  {(ent.data?.contracts ?? []).map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.in_force}>
                      {c.contract_no} · {c.title ?? c.business_type ?? ''} {c.in_force ? `(to ${fmtDate(c.end_date)})` : `(${c.status.toLowerCase()})`}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Licence / product">
              {(p) => (
                <select {...p} className="select" value={licenceId} onChange={(e) => setLicenceId(e.target.value)}>
                  <option value="">Not specific</option>
                  {(ent.data?.licences ?? []).map((l) => (
                    <option key={l.id} value={l.id}>{l.product_name}{l.edition ? ` ${l.edition}` : ''}{l.manufacturer_name ? ` · ${l.manufacturer_name}` : ''}</option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {noContract ? <Notice tone="warn">No contract selected: the ticket will be marked <b>Chargeable</b> and runs on the standard SLA.</Notice> : null}
        </>
      ) : null}

      <Field label="Subject" required>
        {(p) => <input {...p} className="input" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={255} placeholder="What is broken, in the customer's words" />}
      </Field>
      <Field label="Description" required>
        {(p) => <textarea {...p} className="textarea" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Symptoms, when it started, what was tried, error messages" />}
      </Field>

      <div className="form-grid">
        <Field label="SBU" required hint="The team that owns it.">
          {(p) => (
            <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}>
              <option value="">Choose…</option>
              {(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
            </select>
          )}
        </Field>
        <Field label="Type">
          {(p) => <select {...p} className="select" value={ticketType} onChange={(e) => setTicketType(e.target.value)}>{(meta.data?.ticketTypes ?? []).map((x) => <option key={x}>{x}</option>)}</select>}
        </Field>
        <Field label="Came in by">
          {(p) => <select {...p} className="select" value={source} onChange={(e) => setSource(e.target.value)}>{(meta.data?.sources ?? []).map((x) => <option key={x}>{x}</option>)}</select>}
        </Field>
        <Field label="Category">
          {(p) => <select {...p} className="select" value={category} onChange={(e) => setCategory(e.target.value)}>{(meta.data?.categories ?? []).map((x) => <option key={x}>{x}</option>)}</select>}
        </Field>
      </div>
      <div className="form-grid">
        <Field label="Impact">
          {(p) => <select {...p} className="select" value={impact} onChange={(e) => setImpact(e.target.value)}>{(meta.data?.impacts ?? []).map((x) => <option key={x}>{x}</option>)}</select>}
        </Field>
        <Field label="Urgency">
          {(p) => <select {...p} className="select" value={urgency} onChange={(e) => setUrgency(e.target.value)}>{(meta.data?.urgencies ?? []).map((x) => <option key={x}>{x}</option>)}</select>}
        </Field>
        <Field label="Priority" hint="Leave on automatic to work it out from impact and urgency.">
          {(p) => (
            <select {...p} className="select" value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option value="">Automatic</option>
              {(meta.data?.priorities ?? []).map((x) => <option key={x.code} value={x.code}>{x.code} · {x.label}</option>)}
            </select>
          )}
        </Field>
        <Field label="Engineer" hint="Assign now, or leave for the SBU head.">
          {(p) => (
            <select {...p} className="select" value={engineerId} onChange={(e) => setEngineerId(e.target.value)}>
              <option value="">Unassigned</option>
              {(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}
            </select>
          )}
        </Field>
      </div>
    </FormDialog>
  );
}

/* ───────────────────────── the queue ───────────────────────── */

const VIEWS = [
  ['open', 'Open'], ['mine', 'Mine'], ['unassigned', 'Unassigned'], ['breaching', 'At risk'], ['all', 'All'],
] as const;

export default function Tickets() {
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') ?? 'open';
  const priority = sp.get('priority') ?? '';
  const sbuId = sp.get('sbu') ?? '';
  const q = sp.get('q') ?? '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };

  const boot = useBootstrap();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const canCreate = useCan('tickets.create');
  const [adding, setAdding] = useState(false);

  const summary = useQuery({
    queryKey: ['tickets', 'summary'],
    queryFn: async () => (await api.get<{ data: TicketSummary }>('/tickets/summary')).data,
    refetchInterval: 60_000,
  });
  const list = usePagedList<TicketRow>(['tickets'], '/tickets', {
    view, priority: priority || undefined, sbuId: sbuId || undefined, q: q || undefined,
  });

  const s = summary.data;
  const newBtn = canCreate ? <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}><PlusIcon /> New ticket</button> : null;

  return (
    <>
      <PageHead title="Tickets" sub="The service desk queue. SLA clocks run on the contract's cover, or the standard matrix when there is none." actions={newBtn} />

      <div className="kpis">
        <Kpi label="Open" value={s ? fmtInt(s.open) : '—'} sub={s ? `${s.raised_today} raised today` : undefined} />
        <Kpi label="Unassigned" value={s ? fmtInt(s.unassigned) : '—'} sub="no engineer yet" />
        <Kpi label="P1 open" value={s ? fmtInt(s.p1_open) : '—'} sub="critical" />
        <Kpi label="Breached" value={s ? fmtInt(s.breached) : '—'} sub={s ? `${s.approaching} approaching` : undefined} />
        <Kpi label="Waiting" value={s ? fmtInt(s.waiting) : '—'} sub="clock paused" />
        <Kpi label="Resolved today" value={s ? fmtInt(s.resolved_today) : '—'} />
      </div>

      <div className="filters">
        <div className="field">
          <span className="label" id="tv">Show</span>
          <div className="seg" role="group" aria-labelledby="tv">
            {VIEWS.map(([k, label]) => (
              <button key={k} type="button" aria-pressed={view === k} onClick={() => set('view', k)}>{label}</button>
            ))}
          </div>
        </div>
        <label className="field">
          <span className="label">Priority</span>
          <select className="select" value={priority} onChange={(e) => set('priority', e.target.value)}>
            <option value="">Any</option>
            {['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="label">SBU</span>
          <select className="select" value={sbuId} onChange={(e) => set('sbu', e.target.value)}>
            <option value="">All</option>
            {(boot.data?.sbus ?? []).map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}
          </select>
        </label>
        <form className="field" style={{ minWidth: 240 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Ticket no, subject or customer" />
        </form>
      </div>

      <Panel title={VIEWS.find(([k]) => k === view)?.[1] ?? 'Tickets'} count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState />
          : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? (
            <EmptyState
              title={view === 'breaching' ? 'Nothing at risk' : view === 'mine' ? 'Nothing assigned to you' : 'No tickets here'}
              hint={view === 'breaching' ? 'Every open ticket is inside its SLA.' : 'Change the view or filters, or raise a ticket.'}
              action={canCreate && view !== 'breaching' ? newBtn ?? undefined : undefined}
            />
          ) : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead>
                    <tr>
                      <th>Ticket</th><th>Customer</th><th>Priority</th><th>Status</th><th>Engineer</th>
                      <th>Response</th><th>Resolution</th><th className="num">Raised</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.rows.map((t) => (
                      <tr key={t.id}>
                        <td className="wrap">
                          <Link to={`/tickets/${t.id}`} className="id">{t.ticket_no}</Link>
                          <span className="sub">{t.subject}</span>
                        </td>
                        <td className="wrap">{t.customer_name}<span className="sub">{t.sbu_code}{t.contract_no ? ` · ${t.contract_no}` : ` · ${t.scope_type}`}</span></td>
                        <td><PriorityChip priority={t.priority} /></td>
                        <td><ServicePill value={t.status} /></td>
                        <td>{t.primary_engineer_name ?? <span className="muted">Unassigned</span>}</td>
                        <td><TicketSlaPill clock={t.sla.response} label="Response" /></td>
                        <td><TicketSlaPill clock={t.sla.resolution} label="Resolution" /></td>
                        <td className="num nowrap" title={fmtDateTime(t.reported_at)}>{fmtDate(t.reported_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>

      {adding ? (
        <NewTicket
          onClose={() => setAdding(false)}
          onDone={(t) => {
            toast.push('ok', `${t.ticket_no} raised.`);
            void qc.invalidateQueries({ queryKey: ['tickets'] });
            navigate(`/tickets/${t.id}`);
          }}
        />
      ) : null}
    </>
  );
}
