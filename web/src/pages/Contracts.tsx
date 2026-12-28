import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan, useSeesField } from '../lib/auth';
import { dubaiToday, fmtDate, fmtMoney } from '../lib/format';
import { useBootstrap, useEmployees, usePagedList } from '../lib/hooks';
import type { Customer } from '../lib/types';
import type { ContractDetail, ContractRow } from '../lib/service-types';
import { CustomerPicker } from '../components/CustomerPicker';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { ExpiryChip, PriorityChip, ServicePill } from '../components/ServiceBits';
import { DataView, EmptyState, ErrorState, Field, Kpi, LoadingState, MoreButton, Notice, PageHead, Panel, PlusIcon } from '../components/ui';

const BILLING = ['Monthly', 'Quarterly', 'Half-yearly', 'Annual', 'One-time'];
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

function ContractForm({ existing, onClose, onDone }: { existing?: ContractDetail | null; onClose: () => void; onDone: (c: ContractRow) => void }) {
  const boot = useBootstrap();
  const employees = useEmployees();
  const seesValue = useSeesField('sell_price');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const svc = (boot.data?.business_types ?? []).filter((b) => ['AMC', 'SLA', 'MANAGED', 'RENEWAL', 'LICENCE'].includes(b.code));
  const [businessTypeId, setBusinessTypeId] = useState(existing?.business_type_id ?? '');
  const [sbuId, setSbuId] = useState(existing?.sbu_id ?? '');
  const [ownerId, setOwnerId] = useState(existing?.owner_id ?? '');
  const [title, setTitle] = useState(existing?.title ?? '');
  const [ref, setRef] = useState(existing?.customer_reference ?? '');
  const [coverage, setCoverage] = useState(existing?.coverage ?? '');
  const [services, setServices] = useState((existing?.services ?? []).join('\n'));
  const [products, setProducts] = useState((existing?.products_covered ?? []).join('\n'));
  const [startDate, setStartDate] = useState(existing?.start_date ?? dubaiToday());
  const [endDate, setEndDate] = useState(existing?.end_date ?? '');
  const [notice, setNotice] = useState(String(existing?.renewal_notice_days ?? 90));
  const [value, setValue] = useState(existing?.annual_value != null ? String(existing.annual_value) : '');
  const [currency, setCurrency] = useState(existing?.currency ?? 'AED');
  const [billing, setBilling] = useState(existing?.billing_frequency ?? 'Annual');
  const [terms, setTerms] = useState(existing?.payment_terms ?? '');
  const [autoRenew, setAutoRenew] = useState(existing?.auto_renew ?? false);
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const badDates = !!endDate && endDate <= startDate;

  return (
    <FormDialog
      title={existing ? `Edit ${existing.contract_no}` : 'New contract'}
      submitLabel={existing ? 'Save changes' : 'Create contract'}
      wide onClose={onClose}
      disabled={(!existing && !customer) || !title.trim() || !endDate || badDates}
      onSubmit={async () => {
        const body: Record<string, unknown> = {
          businessTypeId: businessTypeId || null, sbuId: sbuId || null, ownerId: ownerId || null, title: title.trim(),
          customerReference: ref.trim() || null, coverage: coverage.trim() || null, services: lines(services),
          productsCovered: lines(products), startDate, endDate, renewalNoticeDays: Number(notice) || 0, currency,
          billingFrequency: billing || null, paymentTerms: terms.trim() || null, autoRenew, notes: notes.trim() || null,
        };
        if (seesValue) body.annualValue = value ? Number(value) : null;
        if (existing) {
          body.rowVersion = existing.row_version;
          onDone((await api.patch<{ data: ContractRow }>(`/contracts/${existing.id}`, body)).data);
        } else {
          onDone((await api.post<{ data: ContractRow }>('/contracts', { ...body, customerId: customer!.id })).data);
        }
      }}
    >
      {existing ? <p><strong>{existing.customer_name}</strong></p> : <CustomerPicker value={customer} onChange={setCustomer} required path="/service/customers" />}
      <Field label="Title" required hint="What the team calls it — “Meridian 24x7 support 2027”.">{(p) => <input {...p} className="input" value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Type">{(p) => <select {...p} className="select" value={businessTypeId} onChange={(e) => setBusinessTypeId(e.target.value)}><option value="">—</option>{svc.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>}</Field>
        <Field label="SBU">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}><option value="">—</option>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}</select>}</Field>
        <Field label="Owner">{(p) => <select {...p} className="select" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}><option value="">Me</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
        <Field label="Customer PO / ref">{(p) => <input {...p} className="input" value={ref} onChange={(e) => setRef(e.target.value)} />}</Field>
      </div>
      <div className="form-grid">
        <Field label="Starts" required>{(p) => <input {...p} className="input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />}</Field>
        <Field label="Ends" required error={badDates ? 'Must end after it starts.' : null}>{(p) => <input {...p} className="input" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />}</Field>
        <Field label="Notice (days)" hint="Shows as Expiring inside this window.">{(p) => <input {...p} className="input" type="number" min={0} max={365} value={notice} onChange={(e) => setNotice(e.target.value)} />}</Field>
        <label className="field" style={{ alignSelf: 'end' }}><span><input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} /> Auto-renews</span></label>
      </div>
      <Field label="Coverage" hint="What the engineer reads when the customer calls: hours, response, on-site terms.">{(p) => <textarea {...p} className="textarea" rows={2} value={coverage} onChange={(e) => setCoverage(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Services" hint="One per line.">{(p) => <textarea {...p} className="textarea" rows={3} value={services} onChange={(e) => setServices(e.target.value)} />}</Field>
        <Field label="Products covered" hint="One per line.">{(p) => <textarea {...p} className="textarea" rows={3} value={products} onChange={(e) => setProducts(e.target.value)} />}</Field>
      </div>
      <div className="form-grid">
        {seesValue ? <Field label="Annual value">{(p) => <input {...p} className="input" type="number" min={0} value={value} onChange={(e) => setValue(e.target.value)} />}</Field> : null}
        <Field label="Currency">{(p) => <select {...p} className="select" value={currency} onChange={(e) => setCurrency(e.target.value)}>{(boot.data?.currencies ?? [{ code: 'AED', name: '' }]).map((c) => <option key={c.code}>{c.code}</option>)}</select>}</Field>
        <Field label="Billing">{(p) => <select {...p} className="select" value={billing} onChange={(e) => setBilling(e.target.value)}>{BILLING.map((b) => <option key={b}>{b}</option>)}</select>}</Field>
        <Field label="Payment terms">{(p) => <input {...p} className="input" value={terms} onChange={(e) => setTerms(e.target.value)} placeholder="30 days" />}</Field>
      </div>
      <Field label="Notes">{(p) => <textarea {...p} className="textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
    </FormDialog>
  );
}

function RenewDialog({ c, onClose, onDone }: { c: ContractDetail; onClose: () => void; onDone: (r: ContractRow) => void }) {
  const seesValue = useSeesField('sell_price');
  const next = new Date(new Date(c.end_date).getTime() + 86_400_000);
  const yearOn = new Date(next.getTime() + 364 * 86_400_000).toISOString().slice(0, 10);
  const [endDate, setEndDate] = useState(yearOn);
  const [value, setValue] = useState(c.annual_value != null ? String(c.annual_value) : '');
  return (
    <FormDialog title={`Renew ${c.contract_no}`} submitLabel="Renew contract" onClose={onClose} disabled={!endDate}
      onSubmit={async () => onDone((await api.post<{ data: ContractRow }>(`/contracts/${c.id}/renew`, {
        endDate, annualValue: seesValue && value ? Number(value) : undefined })).data)}>
      <p>A new contract starts on <strong>{fmtDate(next.toISOString())}</strong>. This one is kept as Renewed and still covers tickets until it ends; the new one covers from its start date. SLA overrides carry across.</p>
      <div className="form-grid">
        <Field label="New end date" required>{(p) => <input {...p} className="input" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />}</Field>
        {seesValue ? <Field label="New annual value">{(p) => <input {...p} className="input" type="number" min={0} value={value} onChange={(e) => setValue(e.target.value)} />}</Field> : null}
      </div>
    </FormDialog>
  );
}

export function ContractDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const canEdit = useCan('contracts.edit');
  const canRenew = useCan('contracts.create');
  const seesValue = useSeesField('sell_price');
  const [dlg, setDlg] = useState<null | 'edit' | 'renew'>(null);
  const query = useQuery({ queryKey: ['contract', id], queryFn: async () => (await api.get<{ data: ContractDetail }>(`/contracts/${id}`)).data });
  return (
    <DataView query={query} label="Loading the contract">
      {(c) => (
        <>
          <PageHead
            crumbs={<><Link to="/contracts">Contracts</Link> / <span className="mono">{c.contract_no}</span></>}
            title={c.title ?? c.contract_no}
            sub={<><ServicePill value={c.status} /> · {c.customer_name} · {c.business_type_name ?? 'Contract'}{c.sbu_code ? ` · ${c.sbu_code}` : ''}</>}
            actions={<>
              {canEdit && !['Renewed', 'Terminated'].includes(c.status) ? <button type="button" className="btn" onClick={() => setDlg('edit')}>Edit</button> : null}
              {canRenew && ['Active', 'Expiring', 'Lapsed'].includes(c.status) ? <button type="button" className="btn btn--primary" onClick={() => setDlg('renew')}>Renew</button> : null}
            </>}
          />
          {c.status === 'Renewed' && c.days_to_expiry >= 0 ? <Notice tone="info">Renewed{c.renewedBy ? ` as ${c.renewedBy.contract_no}` : ''}. This contract still covers tickets until {fmtDate(c.end_date)}.</Notice> : null}
          {c.status === 'Upcoming' ? <Notice tone="info">Starts {fmtDate(c.start_date)}. Until then, tickets run on the contract it renews.</Notice> : null}
          <div className="kpis">
            <Kpi label="Runs" value={`${fmtDate(c.start_date)} – ${fmtDate(c.end_date)}`} sub={<ExpiryChip days={c.days_to_expiry} window={c.renewal_notice_days} />} />
            {seesValue ? <Kpi label="Annual value" value={c.annual_value != null ? fmtMoney(c.annual_value, c.currency, true) : '—'} sub={c.billing_frequency ?? undefined} /> : null}
            <Kpi label="Open tickets" value={String(c.open_tickets)} />
            <Kpi label="Licences" value={String(c.licence_count)} />
            <Kpi label="Owner" value={c.owner_name ?? '—'} sub={c.auto_renew ? 'auto-renews' : `${c.renewal_notice_days} d notice`} />
          </div>
          <div className="split">
            <div className="stack">
              <Panel title="Cover">
                <dl className="kv">
                  <dt>Coverage</dt><dd className="prewrap">{c.coverage ?? <span className="muted">Not written down</span>}</dd>
                  <dt>Services</dt><dd>{c.services.length ? c.services.join(' · ') : <span className="muted">—</span>}</dd>
                  <dt>Products</dt><dd>{c.products_covered.length ? c.products_covered.join(' · ') : <span className="muted">—</span>}</dd>
                  <dt>Customer ref</dt><dd>{c.customer_reference ?? <span className="muted">—</span>}</dd>
                  <dt>Payment</dt><dd>{c.payment_terms ?? <span className="muted">—</span>}</dd>
                  {c.notes ? <><dt>Notes</dt><dd className="prewrap">{c.notes}</dd></> : null}
                </dl>
              </Panel>
              <Panel title="SLA on this contract" count={c.slaOverrides.length}>
                {c.slaOverrides.length === 0 ? <p className="muted">None — tickets run on the <Link to="/sla">standard matrix</Link>.</p> : (
                  <table className="t"><thead><tr><th>Priority</th><th className="num">Response</th><th className="num">Resolution</th><th>Cover</th><th>From</th></tr></thead>
                    <tbody>{c.slaOverrides.map((s) => <tr key={s.id}><td><PriorityChip priority={s.priority} /></td><td className="num">{s.response_hours} h</td><td className="num">{s.resolution_hours != null ? `${s.resolution_hours} h` : '—'}</td><td>{s.coverage}</td><td>{fmtDate(s.effective_from)}</td></tr>)}</tbody></table>
                )}
              </Panel>
            </div>
            <div className="stack">
              <Panel title="Licences" count={c.licences.length} flush>
                {c.licences.length === 0 ? <EmptyState title="No licences linked" /> : (
                  <table className="t"><tbody>{c.licences.map((l) => <tr key={l.id}><td className="wrap"><Link to={`/licences/${l.id}`} className="id">{l.licence_no}</Link><span className="sub">{l.product_name}</span></td><td><ServicePill value={l.status} /></td><td><ExpiryChip days={l.days_to_expiry} /></td></tr>)}</tbody></table>
                )}
              </Panel>
              {c.tickets ? (
                <Panel title="Recent tickets" count={c.tickets.length} flush>
                  {c.tickets.length === 0 ? <EmptyState title="No tickets on this contract" /> : (
                    <table className="t"><tbody>{c.tickets.map((t) => <tr key={t.id}><td className="wrap"><Link to={`/tickets/${t.id}`} className="id">{t.ticket_no}</Link><span className="sub">{t.subject}</span></td><td><PriorityChip priority={t.priority} /></td><td><ServicePill value={t.status} /></td></tr>)}</tbody></table>
                  )}
                </Panel>
              ) : null}
              {c.previous.length || c.renewedBy ? (
                <Panel title="Renewal history">
                  <ul className="plain">
                    {c.renewedBy ? <li>Renewed as <Link to={`/contracts/${c.renewedBy.id}`} className="id">{c.renewedBy.contract_no}</Link></li> : null}
                    {c.previous.map((p) => <li key={p.id}><Link to={`/contracts/${p.id}`} className="id">{p.contract_no}</Link> {fmtDate(p.start_date)} – {fmtDate(p.end_date)}</li>)}
                  </ul>
                </Panel>
              ) : null}
            </div>
          </div>
          {dlg === 'edit' ? <ContractForm existing={c} onClose={() => setDlg(null)} onDone={() => { void qc.invalidateQueries({ queryKey: ['contract', id] }); toast.push('ok', 'Contract updated.'); }} /> : null}
          {dlg === 'renew' ? <RenewDialog c={c} onClose={() => setDlg(null)} onDone={(r) => { toast.push('ok', `Renewed as ${r.contract_no}.`); void qc.invalidateQueries({ queryKey: ['contracts'] }); navigate(`/contracts/${r.id}`); }} /> : null}
        </>
      )}
    </DataView>
  );
}

export default function Contracts() {
  const [sp, setSp] = useSearchParams();
  const status = sp.get('status') ?? '';
  const q = sp.get('q') ?? '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const canCreate = useCan('contracts.create');
  const seesValue = useSeesField('sell_price');
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const list = usePagedList<ContractRow>(['contracts'], '/contracts', { status: status || undefined, q: q || undefined });
  const newBtn = canCreate ? <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}><PlusIcon /> New contract</button> : null;
  return (
    <>
      <PageHead title="AMC & support contracts" sub="What each customer is covered for, and when it runs out. Tickets raised against a contract run on its SLA." actions={newBtn} />
      <div className="filters">
        <div className="field">
          <span className="label" id="cs">Show</span>
          <div className="seg" role="group" aria-labelledby="cs">
            {[['', 'All'], ['InForce', 'In force'], ['Expiring', 'Expiring'], ['Upcoming', 'Upcoming'], ['Lapsed', 'Lapsed'], ['Renewed', 'Renewed']].map(([k, l]) => (
              <button key={k} type="button" aria-pressed={status === k} onClick={() => set('status', k)}>{l}</button>
            ))}
          </div>
        </div>
        <form className="field" style={{ minWidth: 260 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Contract no, title, customer or PO" />
        </form>
      </div>
      <Panel title="Contracts" count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? <EmptyState title="No contracts here" hint="Record AMC, SLA and managed-service contracts so engineers can check cover on every call." action={newBtn ?? undefined} />
          : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Contract</th><th>Customer</th><th>Type</th><th>Runs</th><th>Expires</th>{seesValue ? <th className="num">Annual value</th> : null}<th className="num">Open tickets</th><th>Status</th></tr></thead>
                  <tbody>
                    {list.rows.map((c) => (
                      <tr key={c.id}>
                        <td className="wrap"><Link to={`/contracts/${c.id}`} className="id">{c.contract_no}</Link><span className="sub">{c.title}</span></td>
                        <td className="wrap">{c.customer_name}{c.sbu_code ? <span className="sub">{c.sbu_code}</span> : null}</td>
                        <td>{c.business_type_name ?? <span className="muted">—</span>}</td>
                        <td className="nowrap">{fmtDate(c.start_date)} – {fmtDate(c.end_date)}</td>
                        <td>{['Renewed', 'Terminated'].includes(c.status) ? <span className="muted">—</span> : <ExpiryChip days={c.days_to_expiry} window={c.renewal_notice_days} />}</td>
                        {seesValue ? <td className="num">{c.annual_value != null ? fmtMoney(c.annual_value, c.currency, true) : <span className="muted">—</span>}</td> : null}
                        <td className="num">{c.open_tickets || <span className="muted">0</span>}</td>
                        <td><ServicePill value={c.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>
      {adding ? <ContractForm onClose={() => setAdding(false)} onDone={(c) => { toast.push('ok', `${c.contract_no} created.`); void qc.invalidateQueries({ queryKey: ['contracts'] }); navigate(`/contracts/${c.id}`); }} /> : null}
    </>
  );
}
