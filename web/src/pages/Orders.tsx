import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan, useSeesField } from '../lib/auth';
import { dubaiToday, fmtDate, fmtDateTime, fmtDec, fmtMoney, fmtPct } from '../lib/format';
import { usePagedList } from '../lib/hooks';
import type { PoDetail, PoLine, PoRow, PoSummary, Quotable, Severity } from '../lib/order-types';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { ServicePill } from '../components/ServiceBits';
import { DataView, EmptyState, ErrorState, Field, Kpi, LoadingState, MoreButton, Notice, PageHead, Panel, PlusIcon } from '../components/ui';

const SEV_TONE: Record<Severity, 'crit' | 'warn' | 'info'> = { block: 'crit', hold: 'warn', info: 'info' };
const SEV_LABEL: Record<Severity, string> = { block: 'Blocks', hold: 'Hold', info: 'Note' };

/* ───────────────────────── Record PO ───────────────────────── */

function RecordPo({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const [term, setTerm] = useState('');
  const [picked, setPicked] = useState<Quotable | null>(null);
  const [poNo, setPoNo] = useState('');
  const [poDate, setPoDate] = useState(dubaiToday());
  const [received, setReceived] = useState(dubaiToday());
  const [terms, setTerms] = useState('');
  const [delivery, setDelivery] = useState('');
  const [endCustomer, setEndCustomer] = useState('');
  const [notes, setNotes] = useState('');
  const list = useQuery({
    queryKey: ['orders-quotable', term],
    queryFn: async () => (await api.get<{ data: Quotable[] }>('/orders/quotable', { q: term.trim() || undefined })).data,
  });
  useEffect(() => {
    const m = picked?.payment_terms?.match(/(\d{1,3})\s*days?/i);
    setTerms(m ? m[1] : '30');
  }, [picked]);
  return (
    <FormDialog title="Record a customer PO" submitLabel="Record PO" wide onClose={onClose}
      disabled={!picked || !poNo.trim() || !poDate}
      onSubmit={async () => {
        const r = await api.post<{ data: PoRow }>('/orders', {
          quotationVersionId: picked!.quotation_version_id, customerPoNumber: poNo.trim(), poDate, poReceivedDate: received,
          paymentTermsDays: terms ? Number(terms) : undefined, expectedDelivery: delivery || null,
          endCustomerName: endCustomer.trim() || null, notes: notes.trim() || null,
        });
        onDone(r.data.id);
      }}>
      {!picked ? (
        <>
          <Field label="Which quotation is the customer ordering against?" hint="Approved or submitted quotations on open enquiries.">
            {(p) => <input {...p} className="input" type="search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Enquiry, quotation no. or customer" autoFocus />}
          </Field>
          {list.isPending ? <LoadingState /> : (list.data ?? []).length === 0 ? <p className="muted">No approved or submitted quotation matches.</p> : (
            <div className="table-wrap" style={{ maxHeight: 320, overflow: 'auto' }}>
              <table className="t">
                <thead><tr><th>Quotation</th><th>Customer</th><th>Enquiry</th><th className="num">Total</th><th /></tr></thead>
                <tbody>
                  {(list.data ?? []).map((qv) => (
                    <tr key={qv.quotation_version_id}>
                      <td className="nowrap"><span className="id">{qv.quotation_no}</span> v{qv.version_no} <ServicePill value={qv.status} /></td>
                      <td className="wrap">{qv.customer_name}</td>
                      <td className="wrap"><span className="mono">{qv.enquiry_no}</span><span className="sub">{qv.title}</span></td>
                      <td className="num">{fmtMoney(qv.total_sell, qv.currency)}</td>
                      <td><button type="button" className="btn btn--sm" onClick={() => setPicked(qv)}>{qv.po_count ? `Choose (has ${qv.po_count} PO)` : 'Choose'}</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <>
          <Notice tone="info" title={`${picked.quotation_no} v${picked.version_no} · ${picked.customer_name}`}>
            {picked.title} · {fmtMoney(picked.total_sell, picked.currency)}. Every quoted line is copied; set the quantities and prices to what the PO says.
            {' '}<button type="button" className="linklike" onClick={() => setPicked(null)}>Choose another</button>
          </Notice>
          {picked.po_count ? <Notice tone="warn">This quotation already has {picked.po_count} PO recorded. Only record another if the customer sent a second PO.</Notice> : null}
          <div className="form-grid">
            <Field label="Customer PO number" required>{(p) => <input {...p} className="input" value={poNo} onChange={(e) => setPoNo(e.target.value)} />}</Field>
            <Field label="PO date" required>{(p) => <input {...p} className="input" type="date" value={poDate} max={dubaiToday()} onChange={(e) => setPoDate(e.target.value)} />}</Field>
            <Field label="Received on">{(p) => <input {...p} className="input" type="date" value={received} max={dubaiToday()} onChange={(e) => setReceived(e.target.value)} />}</Field>
            <Field label="Payment terms (days)">{(p) => <input {...p} className="input" type="number" min={0} max={365} value={terms} onChange={(e) => setTerms(e.target.value)} />}</Field>
          </div>
          <div className="form-grid">
            <Field label="Expected delivery">{(p) => <input {...p} className="input" type="date" value={delivery} onChange={(e) => setDelivery(e.target.value)} />}</Field>
            <Field label="End customer" hint="If ordered through a partner.">{(p) => <input {...p} className="input" value={endCustomer} onChange={(e) => setEndCustomer(e.target.value)} />}</Field>
          </div>
          <Field label="Notes">{(p) => <textarea {...p} className="textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
        </>
      )}
    </FormDialog>
  );
}

/* ───────────────────────── detail ───────────────────────── */

function DecideDialog({ po, onClose, onDone }: { po: PoDetail; onClose: () => void; onDone: (d: string) => void }) {
  const [decision, setDecision] = useState<'approve' | 'return'>('approve');
  const [remarks, setRemarks] = useState('');
  const blocks = po.check.flags.filter((f) => f.severity === 'block').length;
  const holds = po.check.flags.filter((f) => f.severity === 'hold').length;
  const needReason = decision === 'return' || blocks + holds > 0;
  return (
    <FormDialog title={`Decide OPR ${po.gt_number}`} submitLabel={decision === 'approve' ? 'Approve OPR' : 'Return for correction'}
      danger={decision === 'return'} onClose={onClose} disabled={needReason && remarks.trim().length < 3}
      onSubmit={async () => { await api.post(`/orders/${po.id}/decide`, { decision, remarks: remarks.trim() || null }); onDone(decision); }}>
      <div className="seg" role="group" aria-label="Decision">
        <button type="button" aria-pressed={decision === 'approve'} onClick={() => setDecision('approve')}>Approve</button>
        <button type="button" aria-pressed={decision === 'return'} onClick={() => setDecision('return')}>Return</button>
      </div>
      {decision === 'approve' ? (
        blocks ? <Notice tone="crit">{blocks} blocking flag{blocks > 1 ? 's' : ''}: only a Super Administrator can approve, with a reason.</Notice>
          : holds ? <Notice tone="warn">{holds} flag{holds > 1 ? 's' : ''} on hold. Say why it is approved anyway.</Notice>
          : <Notice tone="ok">No flags. Approving wins the enquiry and sends the order to Accounts.</Notice>
      ) : <Notice tone="info">It goes back to {po.submitted_by_name ?? 'the person who raised it'} to correct. The GT number stays with it.</Notice>}
      <Field label={decision === 'return' ? 'What needs correcting' : 'Remarks'} required={needReason}>
        {(p) => <textarea {...p} className="textarea" rows={3} value={remarks} onChange={(e) => setRemarks(e.target.value)} />}
      </Field>
    </FormDialog>
  );
}

function LineEdit({ line, currency, onClose, onDone }: { line: PoLine; currency: string; onClose: () => void; onDone: () => void }) {
  const [qty, setQty] = useState(String(line.quantity));
  const [price, setPrice] = useState(String(line.unit_price));
  const [type, setType] = useState(line.line_type);
  return (
    <FormDialog title={`Line ${line.line_no}`} submitLabel="Save line" onClose={onClose}
      onSubmit={async () => { await api.patch(`/order-lines/${line.id}`, { quantity: Number(qty), unitPrice: Number(price), lineType: type }); onDone(); }}>
      <p>{line.description}</p>
      {line.quoted_quantity != null ? <p className="sub">Quoted: {fmtDec(line.quoted_quantity, 0)} × {fmtMoney(line.quoted_unit_price, currency)}</p> : <Notice tone="warn">Not on the quotation: no booked cost.</Notice>}
      <div className="form-grid">
        <Field label="Quantity ordered" hint="0 if the customer did not order it.">{(p) => <input {...p} className="input" type="number" min={0} step="any" value={qty} onChange={(e) => setQty(e.target.value)} />}</Field>
        <Field label={`Unit price (${currency})`}>{(p) => <input {...p} className="input" type="number" min={0} step="any" value={price} onChange={(e) => setPrice(e.target.value)} />}</Field>
        <Field label="Type" hint="Sets which margin hold line applies.">{(p) => <select {...p} className="select" value={type} onChange={(e) => setType(e.target.value as 'Product' | 'Service')}><option>Product</option><option>Service</option></select>}</Field>
      </div>
    </FormDialog>
  );
}

function ExtraLine({ poId, onClose, onDone }: { poId: string; onClose: () => void; onDone: () => void }) {
  const [desc, setDesc] = useState(''); const [pn, setPn] = useState(''); const [qty, setQty] = useState('1'); const [price, setPrice] = useState('');
  const [type, setType] = useState<'Product' | 'Service'>('Product');
  return (
    <FormDialog title="Add a line that was not quoted" submitLabel="Add line" onClose={onClose} disabled={!desc.trim() || !(Number(qty) > 0) || price === ''}
      onSubmit={async () => { await api.post(`/orders/${poId}/lines`, { description: desc.trim(), partNumber: pn.trim() || null, quantity: Number(qty), unitPrice: Number(price), lineType: type }); onDone(); }}>
      <Notice tone="warn">An unquoted line has no booked cost, so the OPR will be flagged. Quote it first if you can.</Notice>
      <Field label="Description" required>{(p) => <input {...p} className="input" value={desc} onChange={(e) => setDesc(e.target.value)} />}</Field>
      <div className="form-grid">
        <Field label="Part number">{(p) => <input {...p} className="input" value={pn} onChange={(e) => setPn(e.target.value)} />}</Field>
        <Field label="Type">{(p) => <select {...p} className="select" value={type} onChange={(e) => setType(e.target.value as 'Product' | 'Service')}><option>Product</option><option>Service</option></select>}</Field>
        <Field label="Quantity" required>{(p) => <input {...p} className="input" type="number" min={0} step="any" value={qty} onChange={(e) => setQty(e.target.value)} />}</Field>
        <Field label="Unit price" required>{(p) => <input {...p} className="input" type="number" min={0} step="any" value={price} onChange={(e) => setPrice(e.target.value)} />}</Field>
      </div>
    </FormDialog>
  );
}

export function OrderDetail() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const seesCost = useSeesField('supplier_cost');
  const [dlg, setDlg] = useState<null | 'decide' | 'submit' | 'accounts' | 'cancel' | 'extra' | { line: PoLine }>(null);
  const query = useQuery({ queryKey: ['order', id], queryFn: async () => (await api.get<{ data: PoDetail }>(`/orders/${id}`)).data });
  const reload = () => { void qc.invalidateQueries({ queryKey: ['order', id] }); void qc.invalidateQueries({ queryKey: ['orders'] }); };
  return (
    <DataView query={query} label="Loading the order">
      {(po) => {
        const seesMargin = po.booked_margin_pct !== undefined;
        const blocks = po.check.flags.filter((f) => f.severity === 'block').length;
        const holds = po.check.flags.filter((f) => f.severity === 'hold').length;
        return (
          <>
            <PageHead
              crumbs={<><Link to="/orders">Customer POs</Link> / <span className="mono">{po.gt_number ?? po.po_ref}</span></>}
              title={<>{po.customer_name} · PO {po.customer_po_number}</>}
              sub={<><ServicePill value={po.status} /> {po.gt_number ? <span className="mono">OPR {po.gt_number}</span> : null} · {po.po_ref} ·{' '}
                <Link to={`/enquiries/${po.enquiry_id}`}>{po.enquiry_no}</Link> · {po.quotation_no} v{po.quotation_version_no}</>}
              actions={<>
                {po.can.edit ? <button type="button" className="btn btn--primary" onClick={() => setDlg('submit')}>{po.status === 'Returned' ? 'Resubmit OPR' : 'Submit OPR'}</button> : null}
                {po.can.approve ? <button type="button" className="btn btn--primary" onClick={() => setDlg('decide')}>Decide OPR</button> : null}
                {po.can.accounts ? <button type="button" className="btn btn--primary" onClick={() => setDlg('accounts')}>Accounts: picked up</button> : null}
                {po.can.createProject ? <button type="button" className="btn" onClick={() => navigate(`/projects?new=${po.id}`)}>Open project</button> : null}
                {!['Cancelled', 'Closed'].includes(po.status) && (po.can.edit || po.can.approve) ? <button type="button" className="btn btn--ghost" onClick={() => setDlg('cancel')}>Cancel</button> : null}
              </>}
            />
            {po.status === 'Returned' && po.decision_remarks ? <Notice tone="crit" title={`Returned by ${po.decided_by_name ?? 'the approver'}`}>{po.decision_remarks}</Notice> : null}
            {po.status === 'Approved' ? (
              <Notice tone="ok" title={`Approved by ${po.decided_by_name ?? '—'} · ${fmtDateTime(po.decided_at)}`}>
                {po.decision_remarks ? <>{po.decision_remarks}. </> : null}
                {po.accounts_actioned_at ? <>Accounts picked it up {fmtDateTime(po.accounts_actioned_at)} ({po.accounts_actioned_by_name}){po.accounts_note ? `: ${po.accounts_note}` : ''}.</>
                  : <>Waiting for Accounts to raise the supplier PO and payment, in <strong>{po.currency}</strong>.</>}
              </Notice>
            ) : null}
            <div className="kpis">
              <Kpi label="PO value" value={fmtMoney(po.po_amount, po.currency)} sub={`${fmtMoney(po.net_value, po.currency)} with VAT`} />
              <Kpi label="Quotation" value={fmtMoney(po.check.totals.quoteTotal, po.currency)}
                sub={po.check.totals.difference ? <span className={po.check.totals.difference < 0 ? 'diff-down' : 'diff-up'}>{po.check.totals.difference > 0 ? '+' : ''}{fmtMoney(po.check.totals.difference, po.currency)} vs quote</span> : 'matches the PO'} />
              {seesMargin ? <Kpi label="Booked margin" value={fmtPct(po.booked_margin_pct)} sub={po.booked_gross_profit != null ? `${fmtMoney(po.booked_gross_profit, po.currency)} GP` : undefined} /> : null}
              {seesCost && po.booked_cost != null ? <Kpi label="Booked cost" value={fmtMoney(po.booked_cost, po.currency)} sub="from the quotation" /> : null}
              <Kpi label="Terms" value={`${po.payment_terms_days} days`} sub={po.expected_delivery ? `delivery ${fmtDate(po.expected_delivery)}` : `PO dated ${fmtDate(po.po_date)}`} />
              <Kpi label="Check" value={blocks ? `${blocks} blocking` : holds ? `${holds} on hold` : 'Clear'} sub={po.checkIsFrozen ? 'as submitted' : 'live'} />
            </div>

            <div className="split split--wide">
              <div className="stack">
                <Panel title={po.checkIsFrozen ? 'Check, as the approver saw it' : 'PO against quotation'} count={po.check.flags.length}>
                  {po.check.flags.length === 0 ? <p className="muted">The PO matches its quotation and the margin is above the hold lines.</p> : (
                    <ul className="flag-list">
                      {po.check.flags.map((f, i) => (
                        <li key={i}><span className={`chip chip--${SEV_TONE[f.severity] === 'info' ? 'accent' : SEV_TONE[f.severity]}`}>{SEV_LABEL[f.severity]}</span> <span>{f.message}</span></li>
                      ))}
                    </ul>
                  )}
                  <p className="sub" style={{ marginTop: 8 }}>Hold lines: {po.check.floors.holdProductPct}% product, {po.check.floors.holdServicePct}% service{po.check.floors.hardFloorPct != null ? `; floor ${po.check.floors.hardFloorPct}%` : ''}.</p>
                </Panel>
                <Panel title="Lines" count={po.lines.length} flush actions={po.can.edit ? <button type="button" className="btn btn--sm" onClick={() => setDlg('extra')}><PlusIcon /> Unquoted line</button> : null}>
                  <div className="table-wrap">
                    <table className="t">
                      <thead><tr><th>#</th><th>Item</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Total</th>
                        {seesCost ? <th className="num">Unit cost</th> : null}{seesMargin ? <th className="num">Margin</th> : null}{po.can.edit ? <th /> : null}</tr></thead>
                      <tbody>
                        {po.lines.map((l) => {
                          const qd = l.quoted_quantity != null && l.quantity !== l.quoted_quantity;
                          const pd = l.quoted_unit_price != null && Math.abs(l.unit_price - l.quoted_unit_price) > 0.005;
                          return (
                            <tr key={l.id} className={l.quantity === 0 ? 'muted' : undefined}>
                              <td>{l.line_no}</td>
                              <td className="wrap">{l.description}<span className="sub">{[l.part_number, l.line_type, l.sbu_code].filter(Boolean).join(' · ')}{!l.quotation_line_id ? ' · not quoted' : ''}</span></td>
                              <td className="num">{fmtDec(l.quantity, 0)}{qd ? <span className="sub">quoted {fmtDec(l.quoted_quantity, 0)}</span> : null}</td>
                              <td className="num">{fmtMoney(l.unit_price, po.currency)}{pd ? <span className={`sub ${l.unit_price < (l.quoted_unit_price ?? 0) ? 'diff-down' : ''}`}>quoted {fmtMoney(l.quoted_unit_price, po.currency)}</span> : null}</td>
                              <td className="num">{fmtMoney(l.line_total, po.currency)}</td>
                              {seesCost ? <td className="num">{l.unit_cost != null ? fmtMoney(l.unit_cost, po.currency) : '—'}</td> : null}
                              {seesMargin ? <td className="num">{l.line_margin_pct != null ? fmtPct(l.line_margin_pct) : '—'}</td> : null}
                              {po.can.edit ? <td><button type="button" className="btn btn--sm btn--ghost" onClick={() => setDlg({ line: l })}>Edit</button></td> : null}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </Panel>
              </div>
              <div className="stack">
                <Panel title="Order">
                  <dl className="kv">
                    <dt>Customer PO</dt><dd className="mono">{po.customer_po_number}</dd>
                    <dt>Dated / received</dt><dd>{fmtDate(po.po_date)} · {fmtDate(po.po_received_date)}</dd>
                    <dt>Account manager</dt><dd>{po.account_manager_name ?? '—'}</dd>
                    {po.end_customer_name ? <><dt>End customer</dt><dd>{po.end_customer_name}</dd></> : null}
                    <dt>Delivery terms</dt><dd className="prewrap">{po.delivery_terms ?? <span className="muted">—</span>}</dd>
                    {po.notes ? <><dt>Notes</dt><dd className="prewrap">{po.notes}</dd></> : null}
                    <dt>Recorded by</dt><dd>{po.created_by_name ?? '—'} · {fmtDateTime(po.created_at)}</dd>
                  </dl>
                </Panel>
                {po.sow ? <Panel title={`Scope of work v${po.sow.version_no}`}><p className="prewrap">{po.sow.scope}</p>{po.sow.exclusions ? <p className="sub prewrap">Excludes: {po.sow.exclusions}</p> : null}</Panel> : null}
                {po.projects && po.projects.length ? (
                  <Panel title="Projects" count={po.projects.length}>
                    <ul className="plain">{po.projects.map((p) => <li key={p.id}><Link to={`/projects/${p.id}`} className="id">{p.project_no}</Link> {p.name} <ServicePill value={p.status} /></li>)}</ul>
                  </Panel>
                ) : null}
                <Panel title="History" count={po.history.length}>
                  <ul className="timeline">
                    {po.history.map((h) => (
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

            {dlg === 'decide' ? <DecideDialog po={po} onClose={() => setDlg(null)} onDone={(d) => { toast.push('ok', d === 'approve' ? `OPR ${po.gt_number} approved.` : 'Returned for correction.'); reload(); }} /> : null}
            {dlg === 'submit' ? <SubmitDialog po={po} onClose={() => setDlg(null)} onDone={(gt) => { toast.push('ok', `OPR ${gt} raised.`); reload(); }} /> : null}
            {dlg === 'accounts' ? (
              <NoteDialog title="Accounts: picked up" label="Note" submit="Mark picked up" hint="Supplier PO number, cheque or transfer reference."
                onClose={() => setDlg(null)} onSubmit={async (note) => { await api.post(`/orders/${po.id}/accounts`, { note }); toast.push('ok', 'Marked as picked up.'); reload(); }} />
            ) : null}
            {dlg === 'cancel' ? (
              <NoteDialog title={`Cancel ${po.gt_number ?? po.po_ref}`} label="Why" submit="Cancel order" danger required
                onClose={() => setDlg(null)} onSubmit={async (note) => { await api.post(`/orders/${po.id}/cancel`, { remarks: note }); toast.push('ok', 'Order cancelled.'); reload(); }} />
            ) : null}
            {dlg === 'extra' ? <ExtraLine poId={po.id} onClose={() => setDlg(null)} onDone={reload} /> : null}
            {dlg && typeof dlg === 'object' ? <LineEdit line={dlg.line} currency={po.currency} onClose={() => setDlg(null)} onDone={reload} /> : null}
          </>
        );
      }}
    </DataView>
  );
}

function SubmitDialog({ po, onClose, onDone }: { po: PoDetail; onClose: () => void; onDone: (gt: string) => void }) {
  const [gt, setGt] = useState('');
  const [remarks, setRemarks] = useState('');
  const blocks = po.check.flags.filter((f) => f.severity === 'block');
  const holds = po.check.flags.filter((f) => f.severity === 'hold');
  const bad = !!gt && !/^GT\d{2}-\d{4,5}$/.test(gt.trim());
  return (
    <FormDialog title={po.status === 'Returned' ? `Resubmit OPR ${po.gt_number}` : 'Raise the OPR'} submitLabel="Submit for approval" onClose={onClose} disabled={bad}
      onSubmit={async () => {
        const r = await api.post<{ data: { gtNumber: string } }>(`/orders/${po.id}/submit`, { gtNumber: gt.trim() || undefined, remarks: remarks.trim() || null });
        onDone(r.data.gtNumber);
      }}>
      {blocks.length ? <Notice tone="crit">{blocks.length} blocking flag{blocks.length > 1 ? 's' : ''}. It can be submitted, but only a Super Administrator can approve it.</Notice>
        : holds.length ? <Notice tone="warn">{holds.length} flag{holds.length > 1 ? 's' : ''} on hold will go to the approver with it.</Notice>
        : <Notice tone="ok">The PO matches its quotation.</Notice>}
      {!po.gt_number ? (
        <Field label="GT number" error={bad ? 'Use the GT26-0085 format.' : null} hint="Leave empty to take the next one. Type one only to continue the existing series the first time.">
          {(p) => <input {...p} className="input mono" value={gt} onChange={(e) => setGt(e.target.value.toUpperCase())} placeholder="Next number" />}
        </Field>
      ) : null}
      <Field label="Note for the approver">{(p) => <textarea {...p} className="textarea" rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />}</Field>
    </FormDialog>
  );
}

function NoteDialog({ title, label, submit, hint, danger, required, onClose, onSubmit }: {
  title: string; label: string; submit: string; hint?: string; danger?: boolean; required?: boolean; onClose: () => void; onSubmit: (note: string | null) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  return (
    <FormDialog title={title} submitLabel={submit} danger={danger} onClose={onClose} disabled={!!required && note.trim().length < 3}
      onSubmit={() => onSubmit(note.trim() || null)}>
      <Field label={label} required={required} hint={hint}>{(p) => <textarea {...p} className="textarea" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
    </FormDialog>
  );
}

/* ───────────────────────── list ───────────────────────── */

export default function Orders() {
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') ?? 'all';
  const q = sp.get('q') ?? '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const canCreate = useCan('customer_pos.create');
  const canApprove = useCan('customer_pos.approve');
  const toast = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const summary = useQuery({ queryKey: ['orders', 'summary'], queryFn: async () => (await api.get<{ data: PoSummary }>('/orders/summary')).data });
  const list = usePagedList<PoRow>(['orders'], '/orders', { view, q: q || undefined });
  const s = summary.data;
  const seesMargin = list.rows.some((r) => r.booked_margin_pct !== undefined);
  const newBtn = canCreate ? <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}><PlusIcon /> Record PO</button> : null;
  return (
    <>
      <PageHead title="Customer POs" sub="Each customer PO is checked against its quotation, then raised as an OPR for approval. Approved orders go to Accounts." actions={newBtn} />
      <div className="kpis">
        <Kpi label="Being prepared" value={String(s?.drafts ?? '—')} sub="draft or returned" />
        <Kpi label="Awaiting approval" value={String(s?.awaiting ?? '—')} sub={canApprove ? 'yours to decide' : 'with the approver'} />
        <Kpi label="For Accounts" value={String(s?.accounts_pending ?? '—')} sub="approved, not picked up" />
        <Kpi label="Approved this month" value={String(s?.approved_this_month ?? '—')} sub={s ? `${fmtMoney(s.approved_aed_this_month, 'AED', true)} in AED orders` : undefined} />
      </div>
      <div className="filters">
        <div className="field">
          <span className="label" id="ov">Show</span>
          <div className="seg" role="group" aria-labelledby="ov">
            {[['all', 'All'], ['mine', 'Mine'], ['awaiting', 'Awaiting approval'], ['accounts', 'For Accounts']].map(([k, l]) => (
              <button key={k} type="button" aria-pressed={view === k} onClick={() => set('view', k === 'all' ? '' : k)}>{l}</button>
            ))}
          </div>
        </div>
        <form className="field" style={{ minWidth: 280 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="GT number, PO number, customer or enquiry" />
        </form>
      </div>
      <Panel title="Orders" count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? <EmptyState title="No orders here" hint="Record the customer's PO against the quotation it answers." action={newBtn ?? undefined} />
          : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>OPR</th><th>Customer</th><th>Customer PO</th><th className="num">Value</th>{seesMargin ? <th className="num">Margin</th> : null}<th>Check</th><th>Status</th><th>Raised</th></tr></thead>
                  <tbody>
                    {list.rows.map((r) => (
                      <tr key={r.id}>
                        <td className="nowrap"><Link to={`/orders/${r.id}`} className="id">{r.gt_number ?? r.po_ref}</Link><span className="sub">{r.enquiry_no}</span></td>
                        <td className="wrap">{r.customer_name}<span className="sub">{r.enquiry_title}</span></td>
                        <td className="mono">{r.customer_po_number}<span className="sub">{fmtDate(r.po_date)}</span></td>
                        <td className="num">{fmtMoney(r.po_amount, r.currency)}</td>
                        {seesMargin ? <td className="num">{r.booked_margin_pct != null ? fmtPct(r.booked_margin_pct) : '—'}</td> : null}
                        <td>{r.status === 'Draft' || r.status === 'Returned' ? <span className="muted">not yet</span>
                          : r.block_count ? <span className="chip chip--crit">{r.block_count} blocking</span>
                          : r.hold_count ? <span className="chip chip--warn">{r.hold_count} on hold</span> : <span className="chip">Clear</span>}</td>
                        <td><ServicePill value={r.status} />{r.status === 'Approved' && !r.accounts_actioned_at ? <span className="sub">Accounts pending</span> : null}</td>
                        <td className="nowrap">{r.submitted_at ? fmtDate(r.submitted_at) : <span className="muted">—</span>}<span className="sub">{r.created_by_name}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>
      {adding ? <RecordPo onClose={() => setAdding(false)} onDone={(id) => { toast.push('ok', 'PO recorded. Check the lines, then submit the OPR.'); void qc.invalidateQueries({ queryKey: ['orders'] }); navigate(`/orders/${id}`); }} /> : null}
    </>
  );
}

