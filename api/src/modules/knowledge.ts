/**
 * Knowledge base — Workora's articles, with a real publishing step.
 *
 * Engineers (knowledge.edit) write and revise drafts; a head (knowledge.approve)
 * publishes. Editing a published article takes it back to In Review rather
 * than changing what everyone is reading, and every published text is kept in
 * kb_article_versions, so "what did the runbook say last month" has an answer.
 *
 * All articles are internal: there is no customer portal in the ERP yet, so
 * Workora's internalOnly flag has nothing to switch between and is dropped.
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { q, q1, tx } from '../core/db.js';
import { require_, scopeFor } from '../core/rbac.js';
import { audit } from '../core/audit.js';
import { badRequest, conflict, gateBlocked, notFound } from '../core/errors.js';
import { nextNumber } from '../core/numbering.js';
import { config } from '../core/config.js';
import {
  cursorQ, decodeCursor, encodeCursor, guard, idParam, isoDate, likeTerm, limitQ, parse, text, txCtx, uuid,
} from './_service-shared.js';
import { ticketScope } from './tickets.js';

export const KB_CATEGORIES = ['Technical Article', 'Troubleshooting Guide', 'SOP', 'Installation Procedure',
  'Upgrade Procedure', 'Vendor Documentation', 'Runbook', 'Security'] as const;
const KB_STATUSES = ['Draft', 'In Review', 'Published', 'Archived'] as const;

const body = z.string().trim().min(1).max(200_000);
const createBody = z.object({
  title: text(),
  summary: z.string().trim().max(2000).nullish(),
  body,
  category: z.enum(KB_CATEGORIES).default('Technical Article'),
  sbuId: uuid.nullish(),
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  reviewDue: isoDate.nullish(),
  ticketId: uuid.optional(),
}).strict();
const patchBody = z.object({
  title: text().optional(),
  summary: z.string().trim().max(2000).nullish(),
  body: body.optional(),
  category: z.enum(KB_CATEGORIES).optional(),
  sbuId: uuid.nullish(),
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  reviewDue: isoDate.nullish(),
  submitForReview: z.boolean().optional(),
  rowVersion: z.number().int().positive(),
}).strict();
const listQuery = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  category: z.enum(KB_CATEGORIES).optional(),
  status: z.enum(KB_STATUSES).optional(),
  sbuId: uuid.optional(),
  manufacturerId: uuid.optional(),
  limit: limitQ,
  cursor: cursorQ,
});

async function companyIdFor(c: pg.PoolClient): Promise<string> {
  const r = await c.query(`SELECT id FROM gw.companies WHERE code = $1 AND is_active`, [config.companyCode]);
  if (!r.rows.length) throw badRequest('no_company', `Company ${config.companyCode} is not set up.`);
  return r.rows[0].id as string;
}

const COLS = `a.id, a.article_no, a.title, a.summary, a.category, a.sbu_id, s.code AS sbu_code,
  a.manufacturer_id, m.name AS manufacturer_name, a.product_id, p.name AS product_name, a.tags, a.status,
  a.version_no, a.owner_id, o.full_name AS owner_name, a.review_due::text AS review_due, a.published_at,
  a.created_at, a.updated_at, a.row_version,
  (a.review_due IS NOT NULL AND a.review_due < current_date AND a.status = 'Published') AS review_overdue`;
const FROM = `FROM gw.kb_articles a
  LEFT JOIN gw.sbus s ON s.id = a.sbu_id
  LEFT JOIN gw.manufacturers m ON m.id = a.manufacturer_id
  LEFT JOIN gw.products p ON p.id = a.product_id
  LEFT JOIN gw.employees o ON o.id = a.owner_id`;

export async function knowledgeRoutes(app: FastifyInstance) {
  app.get('/api/v1/kb', async (req) => {
    const ctx = req.auth;
    require_(ctx, 'knowledge.view');
    const f = parse(listQuery, req.query);
    const canDraft = !!scopeFor(ctx, 'knowledge.edit');
    const params: unknown[] = [];
    const where: string[] = [];
    // Readers see what is published; writers also see drafts in progress.
    if (f.status) {
      if (!canDraft && f.status !== 'Published') return { data: [], nextCursor: null };
      params.push(f.status); where.push(`a.status = $${params.length}`);
    } else {
      // An edited article under review stays readable at its last published version.
      where.push(canDraft ? `a.status <> 'Archived'` : `(a.status = 'Published' OR (a.status = 'In Review' AND a.published_at IS NOT NULL))`);
    }
    if (f.category) { params.push(f.category); where.push(`a.category = $${params.length}`); }
    if (f.sbuId) { params.push(f.sbuId); where.push(`a.sbu_id = $${params.length}`); }
    if (f.manufacturerId) { params.push(f.manufacturerId); where.push(`a.manufacturer_id = $${params.length}`); }
    let rank = '';
    if (f.q) {
      // Full text first (word stems, ranked), then a plain match on the number and tags.
      params.push(f.q);
      const qi = params.length;
      params.push(likeTerm(f.q));
      const li = params.length;
      where.push(`(to_tsvector('english', coalesce(a.title,'') || ' ' || coalesce(a.summary,'') || ' ' || coalesce(a.body,''))
                     @@ plainto_tsquery('english', $${qi})
                   OR a.article_no ILIKE $${li} OR a.title ILIKE $${li} OR EXISTS (SELECT 1 FROM unnest(a.tags) tg WHERE tg ILIKE $${li}))`);
      rank = `ts_rank(to_tsvector('english', coalesce(a.title,'') || ' ' || coalesce(a.summary,'') || ' ' || coalesce(a.body,'')),
                      plainto_tsquery('english', $${qi}))`;
    }
    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const rows = await q(`SELECT ${COLS} ${FROM} WHERE ${where.join(' AND ')}
                           ORDER BY ${rank ? `${rank} DESC, ` : ''}a.updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    return { data: rows.slice(0, f.limit), nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  app.get('/api/v1/kb/:id', async (req) => {
    const ctx = req.auth;
    require_(ctx, 'knowledge.view');
    const { id } = parse(idParam, req.params);
    const row = await q1(`SELECT ${COLS}, a.body, pb.display_name AS published_by_name, cb.display_name AS created_by_name
                            ${FROM} LEFT JOIN gw.users pb ON pb.id = a.published_by LEFT JOIN gw.users cb ON cb.id = a.created_by
                           WHERE a.id = $1`, [id]);
    if (!row) throw notFound('Article');
    if (row.status !== 'Published' && !scopeFor(ctx, 'knowledge.edit')) {
      // Readers get the last published text while a revision is being reviewed; drafts stay hidden.
      if (row.status !== 'In Review' || !row.published_at) throw notFound('Article');
      const v = await q1(`SELECT title, summary, body FROM gw.kb_article_versions WHERE article_id = $1 AND version_no = $2`, [id, row.version_no]);
      if (!v) throw notFound('Article');
      Object.assign(row, v, { status: 'Published' });
    }
    const [versions, tickets] = await Promise.all([
      q(`SELECT v.id, v.version_no, v.title, v.saved_at, u.display_name AS saved_by_name
           FROM gw.kb_article_versions v LEFT JOIN gw.users u ON u.id = v.saved_by
          WHERE v.article_id = $1 ORDER BY v.version_no DESC`, [id]),
      scopeFor(ctx, 'tickets.view')
        ? q(`SELECT t.id, t.ticket_no, t.subject, t.status FROM gw.kb_article_tickets k JOIN gw.tickets t ON t.id = k.ticket_id
              WHERE k.article_id = $1 ORDER BY t.created_at DESC`, [id])
        : Promise.resolve(null),
    ]);
    return { data: { ...row, versions, tickets } };
  });

  app.get('/api/v1/kb/:id/versions/:versionNo', async (req) => {
    const ctx = req.auth;
    require_(ctx, 'knowledge.view');
    const { id, versionNo } = parse(z.object({ id: uuid, versionNo: z.coerce.number().int().positive() }), req.params);
    const v = await q1(`SELECT v.*, u.display_name AS saved_by_name FROM gw.kb_article_versions v
                         LEFT JOIN gw.users u ON u.id = v.saved_by WHERE v.article_id = $1 AND v.version_no = $2`, [id, versionNo]);
    if (!v) throw notFound('Version');
    return { data: v };
  });

  app.post('/api/v1/kb', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'knowledge.create');
    const b = parse(createBody, req.body);
    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'kb_article', companyId, 'KB', 4);
      const r = await c.query(
        `INSERT INTO gw.kb_articles (article_no, title, summary, body, category, sbu_id, manufacturer_id, product_id, tags,
                                     owner_id, review_due, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [no, b.title, b.summary ?? null, b.body, b.category, b.sbuId ?? null, b.manufacturerId ?? null, b.productId ?? null,
         b.tags, ctx.employeeId, b.reviewDue ?? null, ctx.userId]);
      const aid = r.rows[0].id as string;
      if (b.ticketId) {
        const ok = await c.query(`SELECT 1 FROM gw.tickets WHERE id = $1`, [b.ticketId]);
        if (!ok.rows.length) throw badRequest('unknown_ticket', 'That ticket does not exist.');
        await c.query(`INSERT INTO gw.kb_article_tickets (article_id, ticket_id) VALUES ($1,$2)`, [aid, b.ticketId]);
      }
      await audit(c, ctx, { entityType: 'kb_articles', entityId: aid, action: 'create' });
      return aid;
    }));
    reply.code(201);
    return { data: await q1(`SELECT ${COLS}, a.body ${FROM} WHERE a.id = $1`, [id]) };
  });

  app.patch('/api/v1/kb/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'knowledge.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = (await c.query(`SELECT * FROM gw.kb_articles WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!cur) throw notFound('Article');
      if (Number(cur.row_version) !== b.rowVersion) throw conflict('stale', 'Someone else changed this article. Reload it and try again.');
      if (cur.status === 'Archived') throw gateBlocked('An archived article cannot be edited. Restore it as a new article if it is still useful.');
      const map: Record<string, string> = { title: 'title', summary: 'summary', body: 'body', category: 'category',
        sbuId: 'sbu_id', manufacturerId: 'manufacturer_id', productId: 'product_id', tags: 'tags', reviewDue: 'review_due' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      const textChanged = b.title !== undefined || b.body !== undefined || b.summary !== undefined;
      // Changing what a published article says needs a head to look again.
      if (cur.status === 'Published' && textChanged) sets.push(`status = 'In Review'`);
      else if (b.submitForReview && cur.status === 'Draft') sets.push(`status = 'In Review'`);
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()', 'row_version = row_version + 1');
      params.push(id);
      await c.query(`UPDATE gw.kb_articles SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }));
    return { data: await q1(`SELECT ${COLS}, a.body ${FROM} WHERE a.id = $1`, [id]) };
  });

  /** Publishing freezes the text as a numbered version, then makes it the one people read. */
  app.post('/api/v1/kb/:id/publish', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'knowledge.approve');
    const { id } = parse(idParam, req.params);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = (await c.query(`SELECT * FROM gw.kb_articles WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!cur) throw notFound('Article');
      if (cur.status === 'Published') throw gateBlocked('This version is already published.');
      if (cur.status === 'Archived') throw gateBlocked('An archived article cannot be published.');
      const last = await c.query(`SELECT max(version_no) AS v FROM gw.kb_article_versions WHERE article_id = $1`, [id]);
      const next = Number(last.rows[0].v ?? 0) + 1;
      await c.query(`INSERT INTO gw.kb_article_versions (article_id, version_no, title, summary, body, saved_by)
                     VALUES ($1,$2,$3,$4,$5,$6)`, [id, next, cur.title, cur.summary, cur.body, ctx.userId]);
      await c.query(`UPDATE gw.kb_articles SET status = 'Published', version_no = $2, published_at = now(), published_by = $3,
                            updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id, next, ctx.userId]);
      await audit(c, ctx, { entityType: 'kb_articles', entityId: id, action: 'approve', reason: `Published v${next}` });
    }));
    return { data: await q1(`SELECT ${COLS}, a.body ${FROM} WHERE a.id = $1`, [id]) };
  });

  app.post('/api/v1/kb/:id/archive', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'knowledge.approve');
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(1000) }), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const r = await c.query(`UPDATE gw.kb_articles SET status = 'Archived', updated_at = now(), row_version = row_version + 1
                                WHERE id = $1 AND status <> 'Archived' RETURNING id`, [id]);
      if (!r.rows.length) throw notFound('Article');
      await audit(c, ctx, { entityType: 'kb_articles', entityId: id, action: 'update', field: 'status', newValue: 'Archived', reason });
    }));
    return { data: await q1(`SELECT ${COLS}, a.body ${FROM} WHERE a.id = $1`, [id]) };
  });

  /** Ties an article to the ticket it helped solve — the evidence that an article is worth keeping. */
  app.post('/api/v1/tickets/:id/kb', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    require_(ctx, 'knowledge.view');
    const { id } = parse(idParam, req.params);
    const { articleId } = parse(z.object({ articleId: uuid }), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const params: unknown[] = [id];
      const t = await c.query(`SELECT 1 FROM gw.tickets t WHERE t.id = $1 AND ${ticketScope(ctx, scope, params)}`, params);
      if (!t.rows.length) throw notFound('Ticket');
      const a = await c.query(`SELECT 1 FROM gw.kb_articles WHERE id = $1 AND status <> 'Archived'`, [articleId]);
      if (!a.rows.length) throw notFound('Article');
      await c.query(`INSERT INTO gw.kb_article_tickets (article_id, ticket_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [articleId, id]);
    }));
    reply.code(201);
    return { data: { ok: true } };
  });
}
