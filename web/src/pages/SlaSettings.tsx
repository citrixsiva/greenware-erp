import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useCan } from '../lib/auth';
import { fmtDate } from '../lib/format';
import type { ContractRow, SlaMatrixRow } from '../lib/service-types';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { PriorityChip } from '../components/ServiceBits';
import { DataView, EmptyState, Field, Notice, PageHead, Panel, PlusIcon } from '../components/ui';

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];

/** Keep only the row in force today for each contract + priority (rows are sorted newest first). */
function current(rows: SlaMatrixRow[]): SlaMatrixRow[] {
  const today = new Date().toISOString().slice(0, 10);
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (r.effective_from > today) return false;
    const k = `${r.contract_id ?? '-'}|${r.priority}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function TargetDialog({ row, contract, onClose, onDone }: {
  row?: SlaMatrixRow | null; contract?: { id: string; contract_no: string } | null; onClose: () => void; onDone: () => void;
}) {
  const [priority, setPriority] = useState(row?.priority ?? 'P1');
  const [response, setResponse] = useState(row?.response_hours ? String(row.response_hours) : '');
  const [resolution, setResolution] = useState(row?.resolution_hours != null ? String(row.resolution_hours) : '');
  const [coverage, setCoverage] = useState(row?.coverage ?? '8x5');
  const [term, setTerm] = useState('');
  const [picked, setPicked] = useState<{ id: string; contract_no: string } | null>(contract ?? (row?.contract_id ? { id: row.contract_id, contract_no: row.contract_no ?? '' } : null));
  const needsContract = contract !== undefined && !row;
  const found = useQuery({
    queryKey: ['contracts', 'sla-pick', term], enabled: needsContract && !contract && term.trim().length >= 2,
    queryFn: async () => (await api.get<{ data: ContractRow[] }>('/contracts', { q: term.trim(), status: 'InForce', limit: 20 })).data,
  });
  const bad = !!resolution && Number(resolution) < Number(response);
  return (
    <FormDialog
      title={row ? `Change ${row.priority}${row.contract_no ? ` on ${row.contract_no}` : ''}` : needsContract ? 'Contract SLA override' : 'Set a target'}
      submitLabel="Save target" onClose={onClose}
      disabled={!(Number(response) > 0) || bad || (needsContract && !picked)}
      onSubmit={async () => {
        await api.post('/sla/matrix', {
          contractId: picked?.id ?? null, priority, responseHours: Number(response),
          resolutionHours: resolution ? Number(resolution) : null, coverage,
        });
        onDone();
      }}
    >
      <Notice tone="info">The new target applies from today. Tickets already raised keep the targets they were raised with.</Notice>
      {needsContract && !contract ? (
        <>
          <Field label="Contract">{(p) => <input {...p} className="input" type="search" value={term} onChange={(e) => { setTerm(e.target.value); setPicked(null); }} placeholder="Contract no, title or customer" />}</Field>
          {term.trim().length >= 2 ? (
            <Field label="Pick">{(p) => (
              <select {...p} className="select" size={5} value={picked?.id ?? ''} onChange={(e) => { const c = found.data?.find((x) => x.id === e.target.value); setPicked(c ? { id: c.id, contract_no: c.contract_no } : null); }}>
                {(found.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.contract_no} · {c.customer_name} · {c.title}</option>)}
              </select>
            )}</Field>
          ) : null}
        </>
      ) : picked ? <p>Contract <strong>{picked.contract_no}</strong></p> : null}
      <div className="form-grid">
        <Field label="Priority">{(p) => <select {...p} className="select" value={priority} onChange={(e) => setPriority(e.target.value)} disabled={!!row}>{PRIORITIES.map((x) => <option key={x}>{x}</option>)}</select>}</Field>
        <Field label="Response (hours)" required>{(p) => <input {...p} className="input" type="number" min={0.25} step={0.25} value={response} onChange={(e) => setResponse(e.target.value)} />}</Field>
        <Field label="Resolution (hours)" error={bad ? 'Shorter than the response target.' : null} hint="Empty means no resolution target.">{(p) => <input {...p} className="input" type="number" min={0.25} step={0.25} value={resolution} onChange={(e) => setResolution(e.target.value)} />}</Field>
        <Field label="Cover">{(p) => <select {...p} className="select" value={coverage} onChange={(e) => setCoverage(e.target.value)}><option value="8x5">8x5 working hours</option><option value="24x7">24x7</option></select>}</Field>
      </div>
    </FormDialog>
  );
}

export default function SlaSettings() {
  const canSet = useCan('contracts.approve');
  const qc = useQueryClient();
  const toast = useToast();
  const [dlg, setDlg] = useState<null | { row?: SlaMatrixRow | null; contract?: null }>(null);
  const query = useQuery({ queryKey: ['sla-matrix'], queryFn: async () => (await api.get<{ data: SlaMatrixRow[] }>('/sla/matrix')).data });
  const done = () => { void qc.invalidateQueries({ queryKey: ['sla-matrix'] }); toast.push('ok', 'Target saved.'); };
  const fmtH = (h: number | null) => h == null ? <span className="muted">none</span> : h < 1 ? `${Math.round(h * 60)} min` : `${h} h`;
  return (
    <>
      <PageHead title="SLA targets" sub="Response and resolution targets by priority. A contract can override them for its own tickets."
        actions={canSet ? <button type="button" className="btn" onClick={() => setDlg({ contract: null })}><PlusIcon /> Contract override</button> : null} />
      <Notice tone="info">8x5 clocks count Dubai working hours only (Mon–Fri 09:00–18:00, less public holidays). 24x7 clocks count every hour. Pending Customer, Pending Vendor, Pending Internal Team and On Hold stop the resolution clock; nothing stops the response clock.</Notice>
      <DataView query={query} label="Loading targets">
        {(all) => {
          const rows = current(all);
          const std = rows.filter((r) => !r.contract_id);
          const overrides = rows.filter((r) => r.contract_id);
          return (
            <div className="stack">
              <Panel title="Standard matrix" flush>
                <table className="t">
                  <thead><tr><th>Priority</th><th className="num">Response</th><th className="num">Resolution</th><th>Cover</th><th>In force from</th><th /></tr></thead>
                  <tbody>
                    {PRIORITIES.map((p) => {
                      const r = std.find((x) => x.priority === p);
                      return (
                        <tr key={p}>
                          <td><PriorityChip priority={p} /></td>
                          <td className="num">{r ? fmtH(r.response_hours) : <span className="muted">not set</span>}</td>
                          <td className="num">{r ? fmtH(r.resolution_hours) : '—'}</td>
                          <td>{r?.coverage ?? '—'}</td>
                          <td>{r ? fmtDate(r.effective_from) : '—'}</td>
                          <td>{canSet ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ row: r ?? ({ priority: p, contract_id: null, contract_no: null, response_hours: 0, resolution_hours: null, coverage: '8x5' } as SlaMatrixRow) })}>Change</button> : null}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </Panel>
              <Panel title="Contract overrides" count={overrides.length} flush>
                {overrides.length === 0 ? <EmptyState title="No overrides" hint="Every contract's tickets run on the standard matrix." /> : (
                  <table className="t">
                    <thead><tr><th>Contract</th><th>Priority</th><th className="num">Response</th><th className="num">Resolution</th><th>Cover</th><th>From</th><th /></tr></thead>
                    <tbody>
                      {overrides.map((r) => (
                        <tr key={r.id}>
                          <td><Link to={`/contracts/${r.contract_id}`} className="id">{r.contract_no}</Link></td>
                          <td><PriorityChip priority={r.priority} /></td>
                          <td className="num">{fmtH(r.response_hours)}</td>
                          <td className="num">{fmtH(r.resolution_hours)}</td>
                          <td>{r.coverage}</td>
                          <td>{fmtDate(r.effective_from)}</td>
                          <td>{canSet ? <button type="button" className="btn btn--sm" onClick={() => setDlg({ row: r })}>Change</button> : null}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Panel>
            </div>
          );
        }}
      </DataView>
      {dlg ? <TargetDialog row={dlg.row ?? null} contract={dlg.contract} onClose={() => setDlg(null)} onDone={done} /> : null}
    </>
  );
}
