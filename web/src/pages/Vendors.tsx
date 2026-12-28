import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan } from '../lib/auth';
import type { VendorRow } from '../lib/service-types';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { DataView, EmptyState, Field, PageHead, Panel, PlusIcon } from '../components/ui';

interface VendorDetail extends VendorRow {
  products: { id: string; name: string; description: string | null; current_version: string | null; documentation_url: string | null; is_active: boolean; category_name: string | null; sku_count: number }[];
}

function VendorForm({ existing, onClose, onDone }: { existing?: VendorRow | null; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState({
    name: existing?.name ?? '', country: existing?.country ?? '', category: existing?.category ?? '', website: existing?.website ?? '',
    supportPortal: existing?.support_portal ?? '', supportContact: existing?.support_contact ?? '', supportEmail: existing?.support_email ?? '',
    supportPhone: existing?.support_phone ?? '', dealRegPortal: existing?.deal_reg_portal ?? '', notes: existing?.notes ?? '',
  });
  const f = (k: keyof typeof v, label: string, extra: Record<string, unknown> = {}) => (
    <Field label={label} required={k === 'name'}>{(p) => <input {...p} className="input" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} {...extra} />}</Field>
  );
  return (
    <FormDialog title={existing ? `Edit ${existing.name}` : 'New vendor'} submitLabel={existing ? 'Save changes' : 'Add vendor'} wide onClose={onClose}
      disabled={!v.name.trim() || (!!v.country && v.country.length !== 2)}
      onSubmit={async () => {
        const body = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.trim() || null]));
        if (existing) await api.patch(`/vendors/${existing.id}`, body);
        else await api.post('/vendors', body);
        onDone();
      }}>
      <div className="form-grid">
        {f('name', 'Name')}
        {f('category', 'Category', { placeholder: 'Backup, PAM, Firewall…' })}
        {f('country', 'Country (2 letters)', { maxLength: 2 })}
        {f('website', 'Website')}
      </div>
      <div className="form-grid">
        {f('supportPortal', 'Support portal')}
        {f('supportPhone', 'Support phone')}
        {f('supportEmail', 'Support email', { type: 'email' })}
        {f('supportContact', 'Support contact / account')}
      </div>
      {f('dealRegPortal', 'Deal registration portal')}
      <Field label="Notes" hint="Escalation path, partner ID, contract number with the vendor.">{(p) => <textarea {...p} className="textarea" rows={3} value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} />}</Field>
    </FormDialog>
  );
}

function VendorCard({ id, canEdit, onEdit }: { id: string; canEdit: boolean; onEdit: (v: VendorRow) => void }) {
  const query = useQuery({ queryKey: ['vendor', id], queryFn: async () => (await api.get<{ data: VendorDetail }>(`/vendors/${id}`)).data });
  return (
    <DataView query={query} label="Loading">
      {(v) => (
        <Panel title={v.name} actions={canEdit ? <button type="button" className="btn btn--sm" onClick={() => onEdit(v)}>Edit</button> : null}>
          <dl className="kv">
            <dt>Support</dt><dd>
              {v.support_phone ?? <span className="muted">No phone</span>}
              {v.support_email ? <span className="sub"><a href={`mailto:${v.support_email}`}>{v.support_email}</a></span> : null}
              {v.support_portal ? <span className="sub"><a href={v.support_portal} target="_blank" rel="noreferrer">{v.support_portal}</a></span> : null}
              {v.support_contact ? <span className="sub">{v.support_contact}</span> : null}
            </dd>
            {v.website ? <><dt>Website</dt><dd><a href={v.website} target="_blank" rel="noreferrer">{v.website}</a></dd></> : null}
            {v.deal_reg_portal ? <><dt>Deal reg</dt><dd><a href={v.deal_reg_portal} target="_blank" rel="noreferrer">{v.deal_reg_portal}</a></dd></> : null}
            {v.notes ? <><dt>Notes</dt><dd className="prewrap">{v.notes}</dd></> : null}
          </dl>
          <h3 className="h3" style={{ marginTop: 16 }}>Products ({v.products.length})</h3>
          {v.products.length === 0 ? <p className="muted">None in the catalogue.</p> : (
            <ul className="plain">
              {v.products.map((p) => (
                <li key={p.id}>{p.name}{p.current_version ? <span className="chip">{p.current_version}</span> : null}{p.category_name ? <span className="muted">{p.category_name}</span> : null}
                  {p.documentation_url ? <a href={p.documentation_url} target="_blank" rel="noreferrer">docs</a> : null}</li>
              ))}
            </ul>
          )}
        </Panel>
      )}
    </DataView>
  );
}

export default function Vendors() {
  const canEdit = useCan('products.edit');
  const qc = useQueryClient();
  const toast = useToast();
  const [term, setTerm] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<null | { existing: VendorRow | null }>(null);
  const query = useQuery({ queryKey: ['vendors', 'all'], queryFn: async () => (await api.get<{ data: VendorRow[] }>('/vendors', { active: 'all' })).data });
  const t = term.trim().toLowerCase();
  return (
    <>
      <PageHead title="Vendors & products" sub="Who to call when a case goes to the vendor: support lines, portals and what we carry from each."
        actions={canEdit ? <button type="button" className="btn btn--primary" onClick={() => setForm({ existing: null })}><PlusIcon /> New vendor</button> : null} />
      <div className="filters">
        <label className="field" style={{ minWidth: 260 }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Vendor or category" />
        </label>
      </div>
      <div className="split split--wide">
        <Panel title="Vendors" flush>
          <DataView query={query} label="Loading vendors">
            {(rows) => {
              const shown = rows.filter((v) => !t || v.name.toLowerCase().includes(t) || (v.category ?? '').toLowerCase().includes(t));
              return shown.length === 0 ? <EmptyState title="No vendors match" /> : (
                <div className="table-wrap">
                  <table className="t">
                    <thead><tr><th>Vendor</th><th>Support line</th><th className="num">Products</th><th className="num">Active licences</th><th className="num">Open tickets</th></tr></thead>
                    <tbody>
                      {shown.map((v) => (
                        <tr key={v.id} className={v.is_active ? undefined : 'muted'} aria-selected={selected === v.id}>
                          <td className="wrap"><button type="button" className="linklike" onClick={() => setSelected(v.id)}><strong>{v.name}</strong></button><span className="sub">{v.category ?? ''}{v.is_active ? '' : ' · inactive'}</span></td>
                          <td>{v.support_phone ?? <span className="muted">—</span>}</td>
                          <td className="num">{v.product_count}</td>
                          <td className="num">{v.active_licences}</td>
                          <td className="num">{v.open_tickets}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }}
          </DataView>
        </Panel>
        <div>{selected ? <VendorCard id={selected} canEdit={canEdit} onEdit={(v) => setForm({ existing: v })} /> : <Panel title="Vendor"><p className="muted">Pick a vendor to see its support details and products.</p></Panel>}</div>
      </div>
      {form ? (
        <VendorForm existing={form.existing} onClose={() => setForm(null)} onDone={() => {
          void qc.invalidateQueries({ queryKey: ['vendors'] });
          if (form.existing) void qc.invalidateQueries({ queryKey: ['vendor', form.existing.id] });
          toast.push('ok', form.existing ? 'Vendor updated.' : 'Vendor added.');
        }} />
      ) : null}
    </>
  );
}
