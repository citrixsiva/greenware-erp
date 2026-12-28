import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan, useSeesField } from '../lib/auth';
import { fmtDate, fmtMoney } from '../lib/format';
import { useBootstrap, useEmployees, usePagedList } from '../lib/hooks';
import type { Customer } from '../lib/types';
import type { ContractRow, LicenceRow, VendorRow } from '../lib/service-types';
import { CustomerPicker } from '../components/CustomerPicker';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { ExpiryChip, PriorityChip, ServicePill } from '../components/ServiceBits';
import { DataView, EmptyState, ErrorState, Field, Kpi, LoadingState, MoreButton, PageHead, Panel, PlusIcon } from '../components/ui';

interface LicenceDetail extends LicenceRow {
  previous: { id: string; licence_no: string; start_date: string | null; expiry_date: string | null; status: string }[];
  renewedBy: { id: string; licence_no: string } | null;
  tickets: { id: string; ticket_no: string; subject: string; status: string; priority: string }[] | null;
}
interface ServiceMeta { licenceModels: string[]; licenceTypes: string[] }

export const useVendors = () => useQuery({
  queryKey: ['vendors', 'active'], staleTime: 300_000,
  queryFn: async () => (await api.get<{ data: VendorRow[] }>('/vendors')).data,
});
const useServiceMeta = () => useQuery({
  queryKey: ['service-meta'], staleTime: Infinity,
  queryFn: async () => (await api.get<{ data: ServiceMeta }>('/service/meta')).data,
});

function LicenceKey({ value }: { value: string | null }) {
  const [shown, setShown] = useState(false);
  if (!value) return <span className="muted">Not recorded</span>;
  return (
    <span>
      <span className="mono">{shown ? value : `${'•'.repeat(Math.min(12, value.length))}${value.slice(-4)}`}</span>{' '}
      <button type="button" className="linklike" onClick={() => setShown((s) => !s)}>{shown ? 'hide' : 'show'}</button>
    </span>
  );
}

function LicenceForm({ existing, onClose, onDone }: { existing?: LicenceDetail | null; onClose: () => void; onDone: (l: LicenceRow) => void }) {
  const boot = useBootstrap();
  const employees = useEmployees();
  const vendors = useVendors();
  const meta = useServiceMeta();
  const seesCost = useSeesField('supplier_cost');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const customerId = existing?.customer_id ?? customer?.id ?? null;
  const contracts = useQuery({
    queryKey: ['contracts', 'for-customer', customerId], enabled: !!customerId,
    queryFn: async () => (await api.get<{ data: ContractRow[] }>('/contracts', { customerId, status: 'InForce', limit: 50 })).data,
  });
  const [manufacturerId, setManufacturerId] = useState(existing?.manufacturer_id ?? '');
  const [productName, setProductName] = useState(existing?.product_name ?? '');
  const [edition, setEdition] = useState(existing?.edition ?? '');
  const [version, setVersion] = useState(existing?.product_version ?? '');
  const [model, setModel] = useState(existing?.licence_model ?? 'Subscription');
  const [type, setType] = useState(existing?.licence_type ?? 'Paid');
  const [quantity, setQuantity] = useState(String(existing?.quantity ?? 1));
  const [startDate, setStartDate] = useState(existing?.start_date ?? '');
  const [expiryDate, setExpiryDate] = useState(existing?.expiry_date ?? '');
  const [contractId, setContractId] = useState(existing?.contract_id ?? '');
  const [po, setPo] = useState(existing?.purchase_order ?? '');
  const [inv, setInv] = useState(existing?.invoice_reference ?? '');
  const [cost, setCost] = useState(existing?.cost != null ? String(existing.cost) : '');
  const [currency, setCurrency] = useState(existing?.currency ?? 'AED');
  const [key, setKey] = useState(existing?.licence_key ?? '');
  const [sbuId, setSbuId] = useState(existing?.sbu_id ?? '');
  const [ownerId, setOwnerId] = useState(existing?.owner_id ?? '');
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const perpetual = model === 'Perpetual';
  const badDates = !!startDate && !!expiryDate && expiryDate < startDate;
  return (
    <FormDialog
      title={existing ? `Edit ${existing.licence_no}` : 'New licence'}
      submitLabel={existing ? 'Save changes' : 'Record licence'}
      wide onClose={onClose}
      disabled={!customerId || !productName.trim() || badDates || (!perpetual && !expiryDate) || !(Number(quantity) > 0)}
      onSubmit={async () => {
        const body: Record<string, unknown> = {
          manufacturerId: manufacturerId || null, productName: productName.trim(), edition: edition.trim() || null,
          productVersion: version.trim() || null, licenceModel: model, licenceType: type, quantity: Number(quantity),
          startDate: startDate || null, expiryDate: expiryDate || null, contractId: contractId || null,
          purchaseOrder: po.trim() || null, invoiceReference: inv.trim() || null, currency,
          licenceKey: key.trim() || null, sbuId: sbuId || null, ownerId: ownerId || null, notes: notes.trim() || null,
        };
        if (seesCost) body.cost = cost ? Number(cost) : null;
        if (existing) onDone((await api.patch<{ data: LicenceRow }>(`/licences/${existing.id}`, { ...body, rowVersion: existing.row_version })).data);
        else onDone((await api.post<{ data: LicenceRow }>('/licences', { ...body, customerId })).data);
      }}
    >
      {existing ? <p><strong>{existing.customer_name}</strong></p> : <CustomerPicker value={customer} onChange={setCustomer} required path="/service/customers" />}
      <div className="form-grid">
        <Field label="Vendor">{(p) => <select {...p} className="select" value={manufacturerId} onChange={(e) => setManufacturerId(e.target.value)}><option value="">—</option>{(vendors.data ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>}</Field>
        <Field label="Product" required>{(p) => <input {...p} className="input" value={productName} onChange={(e) => setProductName(e.target.value)} placeholder="Commvault Complete Backup & Recovery" />}</Field>
        <Field label="Edition">{(p) => <input {...p} className="input" value={edition} onChange={(e) => setEdition(e.target.value)} />}</Field>
        <Field label="Version">{(p) => <input {...p} className="input" value={version} onChange={(e) => setVersion(e.target.value)} />}</Field>
      </div>
      <div className="form-grid">
        <Field label="Model">{(p) => <select {...p} className="select" value={model} onChange={(e) => setModel(e.target.value)}>{(meta.data?.licenceModels ?? [model]).map((x) => <option key={x}>{x}</option>)}</select>}</Field>
        <Field label="Type">{(p) => <select {...p} className="select" value={type} onChange={(e) => setType(e.target.value)}>{(meta.data?.licenceTypes ?? [type]).map((x) => <option key={x}>{x}</option>)}</select>}</Field>
        <Field label="Quantity" required>{(p) => <input {...p} className="input" type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />}</Field>
        <Field label="Contract">{(p) => <select {...p} className="select" value={contractId} onChange={(e) => setContractId(e.target.value)} disabled={!customerId}><option value="">None</option>{(contracts.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.contract_no} · {c.title}</option>)}</select>}</Field>
      </div>
      <div className="form-grid">
        <Field label="Starts">{(p) => <input {...p} className="input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />}</Field>
        <Field label="Expires" required={!perpetual} hint={perpetual ? 'Leave empty for a perpetual licence.' : undefined} error={badDates ? 'Expires before it starts.' : null}>{(p) => <input {...p} className="input" type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} />}</Field>
        <Field label="SBU">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}><option value="">—</option>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}</select>}</Field>
        <Field label="Owner">{(p) => <select {...p} className="select" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}><option value="">Me</option>{(employees.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}</select>}</Field>
      </div>
      <div className="form-grid">
        <Field label="Supplier PO">{(p) => <input {...p} className="input" value={po} onChange={(e) => setPo(e.target.value)} />}</Field>
        <Field label="Invoice ref">{(p) => <input {...p} className="input" value={inv} onChange={(e) => setInv(e.target.value)} />}</Field>
        {seesCost ? <Field label="Cost">{(p) => <input {...p} className="input" type="number" min={0} value={cost} onChange={(e) => setCost(e.target.value)} />}</Field> : null}
        <Field label="Currency">{(p) => <select {...p} className="select" value={currency} onChange={(e) => setCurrency(e.target.value)}>{(boot.data?.currencies ?? [{ code: 'AED', name: '' }]).map((c) => <option key={c.code}>{c.code}</option>)}</select>}</Field>
      </div>
      <Field label="Licence key / entitlement ID" hint="Visible to everyone who can open licences.">{(p) => <textarea {...p} className="textarea mono" rows={2} value={key} onChange={(e) => setKey(e.target.value)} />}</Field>
      <Field label="Notes">{(p) => <textarea {...p} className="textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
    </FormDialog>
  );
}

function RenewDialog({ l, onClose, onDone }: { l: LicenceDetail; onClose: () => void; onDone: (r: LicenceRow) => void }) {
  const seesCost = useSeesField('supplier_cost');
  const base = l.expiry_date ? new Date(l.expiry_date) : new Date();
  const [expiryDate, setExpiryDate] = useState(new Date(base.getTime() + 365 * 86_400_000).toISOString().slice(0, 10));
  const [quantity, setQuantity] = useState(String(l.quantity));
  const [cost, setCost] = useState('');
  const [key, setKey] = useState('');
  const [po, setPo] = useState('');
  return (
    <FormDialog title={`Renew ${l.licence_no}`} submitLabel="Renew licence" onClose={onClose} disabled={!expiryDate}
      onSubmit={async () => onDone((await api.post<{ data: LicenceRow }>(`/licences/${l.id}/renew`, {
        expiryDate, quantity: Number(quantity) || undefined, cost: seesCost && cost ? Number(cost) : undefined,
        licenceKey: key.trim() || undefined, purchaseOrder: po.trim() || undefined })).data)}>
      <p>A new licence record is made from this one. This one stays on file as Renewed, so the history of keys and costs is kept.</p>
      <div className="form-grid">
        <Field label="New expiry" required>{(p) => <input {...p} className="input" type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} />}</Field>
        <Field label="Quantity">{(p) => <input {...p} className="input" type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />}</Field>
        {seesCost ? <Field label="Cost">{(p) => <input {...p} className="input" type="number" min={0} value={cost} onChange={(e) => setCost(e.target.value)} />}</Field> : null}
        <Field label="Supplier PO">{(p) => <input {...p} className="input" value={po} onChange={(e) => setPo(e.target.value)} />}</Field>
      </div>
      <Field label="New key" hint="Leave empty to keep the current key.">{(p) => <input {...p} className="input mono" value={key} onChange={(e) => setKey(e.target.value)} />}</Field>
    </FormDialog>
  );
}

export function LicenceDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const canEdit = useCan('licences.edit');
  const canRenew = useCan('licences.create');
  const seesCost = useSeesField('supplier_cost');
  const [dlg, setDlg] = useState<null | 'edit' | 'renew'>(null);
  const query = useQuery({ queryKey: ['licence', id], queryFn: async () => (await api.get<{ data: LicenceDetail }>(`/licences/${id}`)).data });
  return (
    <DataView query={query} label="Loading the licence">
      {(l) => (
        <>
          <PageHead
            crumbs={<><Link to="/licences">Licences</Link> / <span className="mono">{l.licence_no}</span></>}
            title={l.product_name}
            sub={<><ServicePill value={l.status} /> · {l.customer_name}{l.manufacturer_name ? ` · ${l.manufacturer_name}` : ''}{l.sbu_code ? ` · ${l.sbu_code}` : ''}</>}
            actions={<>
              {canEdit && ['Active', 'Expiring', 'Expired', 'Suspended'].includes(l.status) ? <button type="button" className="btn" onClick={() => setDlg('edit')}>Edit</button> : null}
              {canRenew && ['Active', 'Expiring', 'Expired'].includes(l.status) ? <button type="button" className="btn btn--primary" onClick={() => setDlg('renew')}>Renew</button> : null}
            </>}
          />
          <div className="kpis">
            <Kpi label="Expires" value={l.expiry_date ? fmtDate(l.expiry_date) : 'Never'} sub={l.status === 'Renewed' ? 'renewed' : <ExpiryChip days={l.days_to_expiry} />} />
            <Kpi label="Quantity" value={String(l.quantity)} sub={`${l.licence_model} · ${l.licence_type}`} />
            {seesCost ? <Kpi label="Cost" value={l.cost != null ? fmtMoney(l.cost, l.currency, true) : '—'} sub={l.purchase_order ?? undefined} /> : null}
            <Kpi label="Owner" value={l.owner_name ?? '—'} />
          </div>
          <div className="split">
            <Panel title="Licence">
              <dl className="kv">
                <dt>Key</dt><dd><LicenceKey value={l.licence_key} /></dd>
                <dt>Edition / version</dt><dd>{[l.edition, l.product_version].filter(Boolean).join(' · ') || <span className="muted">—</span>}</dd>
                <dt>Runs</dt><dd>{l.start_date ? fmtDate(l.start_date) : '—'} – {l.expiry_date ? fmtDate(l.expiry_date) : 'perpetual'}</dd>
                <dt>Contract</dt><dd>{l.contract_no ? <Link to={`/contracts/${l.contract_id}`} className="id">{l.contract_no}</Link> : <span className="muted">None</span>}</dd>
                <dt>PO / invoice</dt><dd>{[l.purchase_order, l.invoice_reference].filter(Boolean).join(' · ') || <span className="muted">—</span>}</dd>
                {l.notes ? <><dt>Notes</dt><dd className="prewrap">{l.notes}</dd></> : null}
              </dl>
            </Panel>
            <div className="stack">
              {l.tickets ? (
                <Panel title="Tickets" count={l.tickets.length} flush>
                  {l.tickets.length === 0 ? <EmptyState title="No tickets on this licence" /> : (
                    <table className="t"><tbody>{l.tickets.map((t) => <tr key={t.id}><td className="wrap"><Link to={`/tickets/${t.id}`} className="id">{t.ticket_no}</Link><span className="sub">{t.subject}</span></td><td><PriorityChip priority={t.priority} /></td><td><ServicePill value={t.status} /></td></tr>)}</tbody></table>
                  )}
                </Panel>
              ) : null}
              {l.previous.length || l.renewedBy ? (
                <Panel title="Renewal history">
                  <ul className="plain">
                    {l.renewedBy ? <li>Renewed as <Link to={`/licences/${l.renewedBy.id}`} className="id">{l.renewedBy.licence_no}</Link></li> : null}
                    {l.previous.map((p) => <li key={p.id}><Link to={`/licences/${p.id}`} className="id">{p.licence_no}</Link> to {p.expiry_date ? fmtDate(p.expiry_date) : '—'}</li>)}
                  </ul>
                </Panel>
              ) : null}
            </div>
          </div>
          {dlg === 'edit' ? <LicenceForm existing={l} onClose={() => setDlg(null)} onDone={() => { void qc.invalidateQueries({ queryKey: ['licence', id] }); toast.push('ok', 'Licence updated.'); }} /> : null}
          {dlg === 'renew' ? <RenewDialog l={l} onClose={() => setDlg(null)} onDone={(r) => { toast.push('ok', `Renewed as ${r.licence_no}.`); void qc.invalidateQueries({ queryKey: ['licences'] }); navigate(`/licences/${r.id}`); }} /> : null}
        </>
      )}
    </DataView>
  );
}

export default function Licences() {
  const [sp, setSp] = useSearchParams();
  const status = sp.get('status') ?? '';
  const q = sp.get('q') ?? '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const canCreate = useCan('licences.create');
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const list = usePagedList<LicenceRow>(['licences'], '/licences', { status: status || undefined, q: q || undefined });
  const newBtn = canCreate ? <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}><PlusIcon /> New licence</button> : null;
  return (
    <>
      <PageHead title="Licences" sub="Software licences we sold or manage, with keys and expiry. Renewal keeps the old record." actions={newBtn} />
      <div className="filters">
        <div className="field">
          <span className="label" id="ls">Show</span>
          <div className="seg" role="group" aria-labelledby="ls">
            {[['', 'All'], ['Active', 'Active'], ['Expiring', 'Expiring'], ['Expired', 'Expired'], ['Renewed', 'Renewed']].map(([k, l]) => (
              <button key={k} type="button" aria-pressed={status === k} onClick={() => set('status', k)}>{l}</button>
            ))}
          </div>
        </div>
        <form className="field" style={{ minWidth: 260 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Licence no, product, customer or PO" />
        </form>
      </div>
      <Panel title="Licences" count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? <EmptyState title="No licences here" action={newBtn ?? undefined} />
          : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Licence</th><th>Customer</th><th>Vendor</th><th className="num">Qty</th><th>Model</th><th>Expires</th><th>Contract</th><th>Status</th></tr></thead>
                  <tbody>
                    {list.rows.map((l) => (
                      <tr key={l.id}>
                        <td className="wrap"><Link to={`/licences/${l.id}`} className="id">{l.licence_no}</Link><span className="sub">{l.product_name}{l.edition ? ` · ${l.edition}` : ''}</span></td>
                        <td className="wrap">{l.customer_name}</td>
                        <td>{l.manufacturer_name ?? <span className="muted">—</span>}</td>
                        <td className="num">{l.quantity}</td>
                        <td>{l.licence_model}</td>
                        <td className="nowrap">{l.expiry_date ? <>{fmtDate(l.expiry_date)} {l.status === 'Active' || l.status === 'Expiring' ? <ExpiryChip days={l.days_to_expiry} /> : null}</> : <span className="muted">perpetual</span>}</td>
                        <td>{l.contract_no ? <Link to={`/contracts/${l.contract_id}`} className="id">{l.contract_no}</Link> : <span className="muted">—</span>}</td>
                        <td><ServicePill value={l.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>
      {adding ? <LicenceForm onClose={() => setAdding(false)} onDone={(l) => { toast.push('ok', `${l.licence_no} recorded.`); void qc.invalidateQueries({ queryKey: ['licences'] }); navigate(`/licences/${l.id}`); }} /> : null}
    </>
  );
}
