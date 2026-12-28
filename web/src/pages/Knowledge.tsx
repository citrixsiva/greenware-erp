import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useCan } from '../lib/auth';
import { fmtDate, fmtDateTime } from '../lib/format';
import { useBootstrap, usePagedList } from '../lib/hooks';
import type { KbDetail, KbRow } from '../lib/service-types';
import { FormDialog, MessageDialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { ServicePill } from '../components/ServiceBits';
import { DataView, EmptyState, ErrorState, Field, LoadingState, MoreButton, Notice, PageHead, Panel, PlusIcon } from '../components/ui';
import { useVendors } from './Licences';

export const KB_CATEGORIES = ['Technical Article', 'Troubleshooting Guide', 'SOP', 'Installation Procedure',
  'Upgrade Procedure', 'Vendor Documentation', 'Runbook', 'Security'];

/** New article, or a revision of one. A revision of a published article goes back for review on save. */
export function KbEditor() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const ticketId = sp.get('ticket');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const boot = useBootstrap();
  const vendors = useVendors();
  const existing = useQuery({ queryKey: ['kb', id], enabled: !!id, queryFn: async () => (await api.get<{ data: KbDetail }>(`/kb/${id}`)).data });
  const ticket = useQuery({
    queryKey: ['ticket', ticketId], enabled: !!ticketId && !id,
    queryFn: async () => (await api.get<{ data: { ticket_no: string; subject: string; description: string; resolution: string | null; sbu_id: string; manufacturer_id: string | null } }>(`/tickets/${ticketId}`)).data,
  });
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState('Troubleshooting Guide');
  const [sbuId, setSbuId] = useState('');
  const [manufacturerId, setManufacturerId] = useState('');
  const [tags, setTags] = useState('');
  const [reviewDue, setReviewDue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seeded, setSeeded] = useState(false);

  useEffect(() => {
    if (seeded) return;
    const a = existing.data;
    if (a) {
      setTitle(a.title); setSummary(a.summary ?? ''); setBody(a.body); setCategory(a.category); setSbuId(a.sbu_id ?? '');
      setManufacturerId(a.manufacturer_id ?? ''); setTags(a.tags.join(', ')); setReviewDue(a.review_due ?? ''); setSeeded(true);
      return;
    }
    const t = ticket.data;
    if (t) {
      setTitle(t.subject);
      setBody(`Symptom\n${t.description}\n\nCause\n\nFix\n${t.resolution ?? ''}\n`);
      setSbuId(t.sbu_id); setManufacturerId(t.manufacturer_id ?? ''); setSeeded(true);
    }
  }, [existing.data, ticket.data, seeded]);

  const save = async (submitForReview: boolean) => {
    setSaving(true);
    const payload = {
      title: title.trim(), summary: summary.trim() || null, body: body.trim(), category, sbuId: sbuId || null,
      manufacturerId: manufacturerId || null, tags: tags.split(',').map((x) => x.trim()).filter(Boolean), reviewDue: reviewDue || null,
    };
    try {
      let saved: KbRow;
      if (existing.data) {
        saved = (await api.patch<{ data: KbRow }>(`/kb/${existing.data.id}`, { ...payload, submitForReview, rowVersion: existing.data.row_version })).data;
      } else {
        saved = (await api.post<{ data: KbRow }>('/kb', { ...payload, ticketId: ticketId ?? undefined })).data;
        if (submitForReview) saved = (await api.patch<{ data: KbRow }>(`/kb/${saved.id}`, { submitForReview: true, rowVersion: saved.row_version })).data;
      }
      void qc.invalidateQueries({ queryKey: ['kb'] });
      if (ticketId) void qc.invalidateQueries({ queryKey: ['ticket', ticketId] });
      toast.push('ok', submitForReview ? 'Sent for review.' : 'Saved.');
      navigate(`/kb/${saved.id}`);
    } catch (e) { setError(errorMessage(e)); } finally { setSaving(false); }
  };

  if (id && existing.isPending) return <LoadingState />;
  if (id && existing.isError) return <ErrorState error={existing.error} />;
  const published = existing.data?.status === 'Published';
  const valid = title.trim().length > 0 && body.trim().length > 0;
  return (
    <>
      <PageHead
        crumbs={<><Link to="/kb">Knowledge base</Link> / {existing.data ? <Link to={`/kb/${existing.data.id}`} className="mono">{existing.data.article_no}</Link> : 'New'}</>}
        title={existing.data ? `Edit ${existing.data.article_no}` : 'New article'}
        sub={ticket.data ? <>From the fix on {ticket.data.ticket_no}</> : undefined}
        actions={<>
          <button type="button" className="btn" disabled={!valid || saving} onClick={() => void save(false)}>Save draft</button>
          <button type="button" className="btn btn--primary" disabled={!valid || saving} onClick={() => void save(true)}>Save and send for review</button>
        </>}
      />
      {published ? <Notice tone="info">Saving a change to the text sends this article back for review. Readers keep seeing version {existing.data!.version_no} until a head publishes the new one.</Notice> : null}
      <div className="split split--wide">
        <Panel title="Article">
          <div className="stack">
            <Field label="Title" required>{(p) => <input {...p} className="input" value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>
            <Field label="Summary" hint="One or two lines that show in search results.">{(p) => <textarea {...p} className="textarea" rows={2} value={summary} onChange={(e) => setSummary(e.target.value)} />}</Field>
            <Field label="Body" required hint="Plain text. Use short headed sections: Symptom, Cause, Fix, Verification.">{(p) => <textarea {...p} className="textarea mono" rows={22} value={body} onChange={(e) => setBody(e.target.value)} />}</Field>
          </div>
        </Panel>
        <Panel title="Filing">
          <div className="stack">
            <Field label="Category">{(p) => <select {...p} className="select" value={category} onChange={(e) => setCategory(e.target.value)}>{KB_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>}</Field>
            <Field label="SBU">{(p) => <select {...p} className="select" value={sbuId} onChange={(e) => setSbuId(e.target.value)}><option value="">All SBUs</option>{(boot.data?.sbus ?? []).map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</select>}</Field>
            <Field label="Vendor">{(p) => <select {...p} className="select" value={manufacturerId} onChange={(e) => setManufacturerId(e.target.value)}><option value="">—</option>{(vendors.data ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>}</Field>
            <Field label="Tags" hint="Comma separated.">{(p) => <input {...p} className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="ddb, aux copy, v11" />}</Field>
            <Field label="Review by" hint="When someone should check it is still right.">{(p) => <input {...p} className="input" type="date" value={reviewDue} onChange={(e) => setReviewDue(e.target.value)} />}</Field>
          </div>
        </Panel>
      </div>
      {error ? <MessageDialog title="Not saved" message={error} onClose={() => setError(null)} /> : null}
    </>
  );
}

export function KbArticle() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const canEdit = useCan('knowledge.edit');
  const canApprove = useCan('knowledge.approve');
  const [archiving, setArchiving] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const query = useQuery({ queryKey: ['kb', id], queryFn: async () => (await api.get<{ data: KbDetail }>(`/kb/${id}`)).data });
  const old = useQuery({
    queryKey: ['kb', id, 'v', version], enabled: version != null,
    queryFn: async () => (await api.get<{ data: { title: string; summary: string | null; body: string; saved_at: string; saved_by_name: string | null } }>(`/kb/${id}/versions/${version}`)).data,
  });
  const publish = async () => {
    try { await api.post(`/kb/${id}/publish`, {}); void qc.invalidateQueries({ queryKey: ['kb'] }); toast.push('ok', 'Published.'); }
    catch (e) { setBlocked(errorMessage(e)); }
  };
  return (
    <DataView query={query} label="Loading the article">
      {(a) => {
        const shown = version != null && old.data ? old.data : a;
        return (
          <>
            <PageHead
              crumbs={<><Link to="/kb">Knowledge base</Link> / <span className="mono">{a.article_no}</span></>}
              title={shown.title}
              sub={<><ServicePill value={a.status} /> · {a.category}{a.sbu_code ? ` · ${a.sbu_code}` : ''}{a.manufacturer_name ? ` · ${a.manufacturer_name}` : ''} · v{a.version_no}</>}
              actions={<>
                {canEdit && a.status !== 'Archived' ? <Link to={`/kb/${a.id}/edit`} className="btn">Edit</Link> : null}
                {canApprove && (a.status === 'Draft' || a.status === 'In Review') ? <button type="button" className="btn btn--primary" onClick={() => void publish()}>Publish</button> : null}
                {canApprove && a.status !== 'Archived' ? <button type="button" className="btn btn--ghost" onClick={() => setArchiving(true)}>Archive</button> : null}
              </>}
            />
            {a.review_overdue ? <Notice tone="warn">This article was due for review on {fmtDate(a.review_due!)}. Check it is still right before relying on it.</Notice> : null}
            {version != null ? <Notice tone="info">You are reading version {version}{old.data ? `, saved ${fmtDateTime(old.data.saved_at)}` : ''}. <button type="button" className="linklike" onClick={() => setVersion(null)}>Back to current</button></Notice> : null}
            <div className="split split--wide">
              <Panel>
                {shown.summary ? <p className="lede">{shown.summary}</p> : null}
                <div className="prewrap kb-body">{shown.body}</div>
              </Panel>
              <div className="stack">
                <Panel title="About">
                  <dl className="kv">
                    <dt>Owner</dt><dd>{a.owner_name ?? '—'}</dd>
                    <dt>Published</dt><dd>{a.published_at ? `${fmtDateTime(a.published_at)}${a.published_by_name ? ` by ${a.published_by_name}` : ''}` : <span className="muted">Not yet</span>}</dd>
                    <dt>Updated</dt><dd>{fmtDateTime(a.updated_at)}</dd>
                    {a.review_due ? <><dt>Review by</dt><dd>{fmtDate(a.review_due)}</dd></> : null}
                    {a.tags.length ? <><dt>Tags</dt><dd>{a.tags.map((t) => <span key={t} className="chip" style={{ marginRight: 4 }}>{t}</span>)}</dd></> : null}
                  </dl>
                </Panel>
                {a.versions.length ? (
                  <Panel title="Versions" count={a.versions.length}>
                    <ul className="plain">
                      {a.versions.map((v) => (
                        <li key={v.id}><button type="button" className="linklike" onClick={() => setVersion(v.version_no)}>v{v.version_no}</button> {fmtDate(v.saved_at)} {v.saved_by_name ? <span className="muted">· {v.saved_by_name}</span> : null}</li>
                      ))}
                    </ul>
                  </Panel>
                ) : null}
                {a.tickets ? (
                  <Panel title="Used on tickets" count={a.tickets.length}>
                    {a.tickets.length === 0 ? <p className="muted">Not linked to any ticket yet.</p> : (
                      <ul className="plain">{a.tickets.map((t) => <li key={t.id}><Link to={`/tickets/${t.id}`} className="id">{t.ticket_no}</Link> {t.subject}</li>)}</ul>
                    )}
                  </Panel>
                ) : null}
              </div>
            </div>
            {archiving ? <ArchiveDialog id={a.id} onClose={() => setArchiving(false)} onDone={() => { void qc.invalidateQueries({ queryKey: ['kb'] }); toast.push('ok', 'Archived.'); }} /> : null}
            {blocked ? <MessageDialog title="That could not be done" message={blocked} onClose={() => setBlocked(null)} /> : null}
          </>
        );
      }}
    </DataView>
  );
}

function ArchiveDialog({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  return (
    <FormDialog title="Archive article" submitLabel="Archive" danger onClose={onClose} disabled={reason.trim().length < 3}
      onSubmit={async () => { await api.post(`/kb/${id}/archive`, { reason: reason.trim() }); onDone(); }}>
      <p>Archived articles drop out of search. Their versions and ticket links are kept.</p>
      <Field label="Why" required>{(p) => <input {...p} className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Superseded by KB-…, product retired…" />}</Field>
    </FormDialog>
  );
}

export default function Knowledge() {
  const [sp, setSp] = useSearchParams();
  const q = sp.get('q') ?? '';
  const category = sp.get('category') ?? '';
  const status = sp.get('status') ?? '';
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const canCreate = useCan('knowledge.create');
  const canEdit = useCan('knowledge.edit');
  const list = usePagedList<KbRow>(['kb'], '/kb', { q: q || undefined, category: category || undefined, status: status || undefined });
  const newBtn = canCreate ? <Link to="/kb/new" className="btn btn--primary"><PlusIcon /> New article</Link> : null;
  return (
    <>
      <PageHead title="Knowledge base" sub="Fixes, procedures and runbooks the team has proven. Search before you start a ticket from scratch." actions={newBtn} />
      <div className="filters">
        <form className="field" style={{ minWidth: 320, flex: 1 }} onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <span className="label">Search</span>
          <input className="input" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Error message, product, KB number or tag" />
        </form>
        <label className="field">
          <span className="label">Category</span>
          <select className="select" value={category} onChange={(e) => set('category', e.target.value)}><option value="">All</option>{KB_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        {canEdit ? (
          <label className="field">
            <span className="label">Status</span>
            <select className="select" value={status} onChange={(e) => set('status', e.target.value)}><option value="">All but archived</option>{['Draft', 'In Review', 'Published', 'Archived'].map((s) => <option key={s}>{s}</option>)}</select>
          </label>
        ) : null}
      </div>
      <Panel title={q ? `Results for “${q}”` : 'Articles'} count={list.isPending ? '' : `${list.rows.length}${list.hasMore ? '+' : ''}`} flush>
        {list.isPending ? <LoadingState /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          : list.rows.length === 0 ? <EmptyState title={q ? 'Nothing matches' : 'No articles yet'} hint={q ? 'Try fewer or different words.' : 'When a fix is worth repeating, write it up from the ticket.'} action={newBtn ?? undefined} />
          : (
            <>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Article</th><th>Category</th><th>Vendor</th><th>Updated</th><th>Status</th></tr></thead>
                  <tbody>
                    {list.rows.map((a) => (
                      <tr key={a.id}>
                        <td className="wrap"><Link to={`/kb/${a.id}`}><strong>{a.title}</strong></Link><span className="sub"><span className="mono">{a.article_no}</span>{a.summary ? ` · ${a.summary}` : ''}</span>
                          {a.tags.length ? <span className="sub">{a.tags.slice(0, 5).map((t) => `#${t}`).join(' ')}</span> : null}</td>
                        <td>{a.category}{a.sbu_code ? <span className="sub">{a.sbu_code}</span> : null}</td>
                        <td>{a.manufacturer_name ?? <span className="muted">—</span>}</td>
                        <td className="nowrap">{fmtDate(a.updated_at)}</td>
                        <td><ServicePill value={a.status} />{a.review_overdue ? <span className="chip chip--warn" style={{ marginLeft: 4 }}>Review due</span> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MoreButton cursor={list.hasMore ? 'y' : null} loading={list.isFetchingNextPage} onMore={list.more} />
            </>
          )}
      </Panel>
    </>
  );
}
