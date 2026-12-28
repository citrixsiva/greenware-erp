/**
 * Service desk tickets — the core of the Workora port.
 *
 * Permission: `tickets.*`. Scope follows the matrix:
 *   A  every ticket
 *   S  tickets in the caller's SBUs, plus any ticket they are working or raised
 *   O  tickets they are working, raised or watch, plus — for sales — the
 *      tickets of customers they account-manage
 * Cancelling a ticket needs `tickets.approve` (SBU heads): an engineer closes a
 * duplicate as Resolved with the code "Duplicate", which keeps the record honest.
 *
 * SLA: targets come from gw.sla_priority_matrix (a contract's own rows first,
 * then the standard matrix) and are copied onto the ticket when it is raised
 * and whenever its priority or contract changes. Both clocks are computed on
 * read; see ticketSla in _service-shared.ts.
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { q, q1, tx } from '../core/db.js';
import type { Row } from '../core/db.js';
import { require_, scopeFor } from '../core/rbac.js';
import { audit } from '../core/audit.js';
import { badRequest, conflict, forbidden, gateBlocked, notFound } from '../core/errors.js';
import { nextNumber } from '../core/numbering.js';
import { config } from '../core/config.js';
import { slaHoursBetween } from '../core/sla.js';
import type { AuthCtx, Scope } from '../core/types.js';
import {
  CLOSED_STATUSES, PAUSE_STATUSES, cursorQ, decodeCursor, encodeCursor, guard, idParam, isClosed, isPause,
  contractInForceSql, isoDate, likeTerm, limitQ, longText, parse, text, ticketSla, txCtx, uuid,
} from './_service-shared.js';

/* ───────────────────────── vocabularies (Workora's own) ───────────────────────── */

export const TICKET_STATUSES = ['New', 'Open', 'Assigned', 'In Progress', 'On Hold', 'Pending Customer', 'Pending Vendor',
  'Pending Internal Team', 'Escalated', 'Reopened', 'Resolved', 'Closed', 'Cancelled'] as const;
export const TICKET_TYPES = ['Incident', 'Technical Support', 'Service Request', 'Product Issue', 'Configuration Support',
  'Installation Support', 'Upgrade Support', 'Migration Support', 'Maintenance Support', 'Other'] as const;
export const SOURCES = ['Email', 'Phone', 'Portal', 'Walk-in', 'Monitoring', 'Chat', 'Other'] as const;
export const CATEGORIES = ['Hardware', 'Software', 'Network', 'Access', 'Other'] as const;
export const SUPPORT_TYPES = ['Break-fix', 'Consulting', 'Implementation', 'Training'] as const;
export const MODES = ['Remote', 'On-site', 'Phone'] as const;
export const SCOPE_TYPES = ['In-scope', 'Out-of-scope', 'Chargeable'] as const;
export const IMPACTS = ['Single user', 'Department', 'Site', 'Organization'] as const;
export const URGENCIES = ['Low', 'Medium', 'High', 'Critical'] as const;
export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export const LEVELS = ['L1', 'L2', 'L3'] as const;
export const RESOLUTION_CODES = ['Fixed', 'Workaround provided', 'Configuration change', 'Replaced hardware', 'Vendor fix',
  'No fault found', 'Duplicate', 'Not reproducible', 'Other'] as const;
export const CLOSURE_CODES = ['Resolved and confirmed', 'Auto-closed', 'Customer approved', 'No response', 'Cancelled'] as const;
export const WORK_TYPES = ['Support', 'Meeting', 'Travel', 'Documentation', 'Research'] as const;
export const TASK_STATUSES = ['To Do', 'In Progress', 'Done', 'Cancelled'] as const;

/**
 * Priority from impact and urgency, when the caller does not set one.
 * Single user + Medium (the defaults) lands on P3, Workora's "Medium".
 */
export function derivePriority(impact: string, urgency: string): (typeof PRIORITIES)[number] {
  const i = { 'Single user': 1, Department: 2, Site: 3, Organization: 4 }[impact] ?? 1;
  const u = { Low: 1, Medium: 2, High: 3, Critical: 4 }[urgency] ?? 2;
  const s = i + u;
  return s >= 7 ? 'P1' : s >= 5 ? 'P2' : s >= 3 ? 'P3' : 'P4';
}

/* ───────────────────────── schemas ───────────────────────── */

const ticketFields = {
  customerId: uuid,
  contactId: uuid.nullish(),
  requesterName: text().nullish(),
  requesterEmail: z.string().trim().email().max(255).nullish(),
  requesterPhone: text(64).nullish(),
  contractId: uuid.nullish(),
  licenceId: uuid.nullish(),
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  productVersion: text(64).nullish(),
  sbuId: uuid.nullish(),
  technologyId: uuid.nullish(),
  ticketType: z.enum(TICKET_TYPES).default('Incident'),
  source: z.enum(SOURCES).default('Email'),
  category: z.enum(CATEGORIES).default('Software'),
  subcategory: text(120).nullish(),
  item: text(120).nullish(),
  supportType: z.enum(SUPPORT_TYPES).default('Break-fix'),
  mode: z.enum(MODES).default('Remote'),
  scopeType: z.enum(SCOPE_TYPES).optional(),
  impact: z.enum(IMPACTS).default('Single user'),
  urgency: z.enum(URGENCIES).default('Medium'),
  priority: z.enum(PRIORITIES).optional(),
  level: z.enum(LEVELS).default('L2'),
  subject: text(),
  description: z.string().trim().min(1).max(20_000),
  internalNotes: longText.nullish(),
  primaryEngineerId: uuid.nullish(),
  secondaryEngineerId: uuid.nullish(),
  dueDate: isoDate.nullish(),
  plannedEffortHours: z.number().min(0).max(10_000).nullish(),
  parentTicketId: uuid.nullish(),
  vendorCaseRef: text(120).nullish(),
  reportedAt: z.string().datetime({ offset: true }).optional(),
};
const createBody = z.object({
  ...ticketFields,
  engineerIds: z.array(uuid).max(20).default([]),
  watcherEmails: z.array(z.string().trim().email().max(255)).max(20).default([]),
});
const patchBody = z.object({
  contactId: uuid.nullish(),
  requesterName: text().nullish(),
  requesterEmail: z.string().trim().email().max(255).nullish(),
  requesterPhone: text(64).nullish(),
  contractId: uuid.nullish(),
  licenceId: uuid.nullish(),
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  productVersion: text(64).nullish(),
  sbuId: uuid.optional(),
  technologyId: uuid.nullish(),
  ticketType: z.enum(TICKET_TYPES).optional(),
  source: z.enum(SOURCES).optional(),
  category: z.enum(CATEGORIES).optional(),
  subcategory: text(120).nullish(),
  item: text(120).nullish(),
  supportType: z.enum(SUPPORT_TYPES).optional(),
  mode: z.enum(MODES).optional(),
  scopeType: z.enum(SCOPE_TYPES).optional(),
  impact: z.enum(IMPACTS).optional(),
  urgency: z.enum(URGENCIES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  level: z.enum(LEVELS).optional(),
  subject: text().optional(),
  description: z.string().trim().min(1).max(20_000).optional(),
  internalNotes: longText.nullish(),
  primaryEngineerId: uuid.nullish(),
  secondaryEngineerId: uuid.nullish(),
  dueDate: isoDate.nullish(),
  plannedEffortHours: z.number().min(0).max(10_000).nullish(),
  parentTicketId: uuid.nullish(),
  vendorCaseRef: text(120).nullish(),
  rowVersion: z.number().int().positive(),
}).strict();

const statusBody = z.object({
  status: z.enum(TICKET_STATUSES),
  remarks: z.string().trim().max(5000).nullish(),
  resolution: z.string().trim().max(20_000).nullish(),
  resolutionCode: z.enum(RESOLUTION_CODES).nullish(),
  closureCode: z.enum(CLOSURE_CODES).nullish(),
  vendorCaseRef: text(120).nullish(),
});

const listQuery = z.object({
  view: z.enum(['open', 'mine', 'unassigned', 'breaching', 'all']).default('open'),
  status: z.string().max(400).optional(),
  priority: z.enum(PRIORITIES).optional(),
  sbuId: uuid.optional(),
  customerId: uuid.optional(),
  engineerId: uuid.optional(),
  contractId: uuid.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: limitQ,
  cursor: cursorQ,
});

const commentBody = z.object({ body: z.string().trim().min(1).max(20_000), isInternal: z.boolean().default(false) });
const worklogBody = z.object({
  employeeId: uuid.optional(),
  taskId: uuid.nullish(),
  workDate: isoDate,
  startTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
  durationHours: z.number().positive().max(24).optional(),
  workType: z.enum(WORK_TYPES).default('Support'),
  billable: z.boolean().default(true),
  description: z.string().trim().min(1).max(5000),
});
const worklogCorrectBody = z.object({ reason: z.string().trim().min(3).max(1000) });
const taskBody = z.object({
  title: text(),
  description: longText.nullish(),
  assigneeId: uuid.nullish(),
  sbuId: uuid.nullish(),
  priority: z.enum(PRIORITIES).default('P3'),
  dueDate: isoDate.nullish(),
  estimatedHours: z.number().min(0).max(10_000).nullish(),
});
const taskPatch = z.object({
  title: text().optional(),
  description: longText.nullish(),
  assigneeId: uuid.nullish(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  dueDate: isoDate.nullish(),
  estimatedHours: z.number().min(0).max(10_000).nullish(),
}).strict();
const watcherBody = z.object({ userId: uuid.optional(), email: z.string().trim().email().max(255).optional() })
  .refine((b) => !!b.userId !== !!b.email, { message: 'Give a user or an email address, not both.' });

/* ───────────────────────── helpers ───────────────────────── */

async function companyIdFor(c: pg.PoolClient): Promise<string> {
  const r = await c.query(`SELECT id FROM gw.companies WHERE code = $1 AND is_active`, [config.companyCode]);
  if (!r.rows.length) throw badRequest('no_company', `Company ${config.companyCode} is not set up.`);
  return r.rows[0].id as string;
}

/** The scope predicate for tickets, aliased `t`, appended to `params`. */
export function ticketScope(ctx: AuthCtx, scope: Scope, params: unknown[]): string {
  if (scope === 'A' || scope === 'D') return 'TRUE';
  const parts: string[] = [];
  if (ctx.employeeId) {
    params.push(ctx.employeeId);
    const e = `$${params.length}`;
    parts.push(`t.primary_engineer_id = ${e}`, `t.secondary_engineer_id = ${e}`,
      `EXISTS (SELECT 1 FROM gw.ticket_engineers te WHERE te.ticket_id = t.id AND te.employee_id = ${e})`,
      `EXISTS (SELECT 1 FROM gw.ticket_tasks tt WHERE tt.ticket_id = t.id AND tt.assignee_id = ${e})`,
      `EXISTS (SELECT 1 FROM gw.customers cu WHERE cu.id = t.customer_id AND cu.account_manager_id = ${e})`);
  }
  params.push(ctx.userId);
  parts.push(`t.created_by = $${params.length}`,
    `EXISTS (SELECT 1 FROM gw.ticket_watchers tw WHERE tw.ticket_id = t.id AND tw.user_id = $${params.length})`);
  if ((scope === 'S' || scope === 'T') && ctx.sbuIds.length) {
    params.push(ctx.sbuIds);
    parts.push(`t.sbu_id = ANY($${params.length}::uuid[])`);
  }
  return `(${parts.join(' OR ')})`;
}

const LIST_COLS = `
  t.id, t.ticket_no, t.subject, t.status, t.priority, t.level, t.ticket_type, t.category, t.source,
  t.customer_id, cu.name AS customer_name, cu.customer_code,
  t.sbu_id, s.code AS sbu_code,
  t.primary_engineer_id, pe.full_name AS primary_engineer_name,
  t.contract_id, ct.contract_no,
  t.scope_type, t.due_date, t.reported_at, t.created_at, t.updated_at,
  t.sla_coverage, t.response_target_hours, t.resolution_target_hours,
  t.first_response_at, t.resolved_at, t.closed_at, t.sla_paused_since, t.sla_paused_hours,
  (SELECT count(*)::int FROM gw.ticket_comments c WHERE c.ticket_id = t.id) AS comment_count`;
const LIST_FROM = `
  FROM gw.tickets t
  JOIN gw.customers cu ON cu.id = t.customer_id
  JOIN gw.sbus s ON s.id = t.sbu_id
  LEFT JOIN gw.employees pe ON pe.id = t.primary_engineer_id
  LEFT JOIN gw.contracts ct ON ct.id = t.contract_id`;

/** Strips the raw SLA columns once they have been turned into the sla object. */
async function withSla<T extends Row>(row: T): Promise<Row> {
  const sla = await ticketSla(row as never);
  const out: Row = { ...row, sla };
  for (const k of ['response_target_hours', 'resolution_target_hours', 'sla_paused_hours', 'sla_paused_since']) delete out[k];
  return out;
}

async function loadTicket(c: pg.PoolClient, ctx: AuthCtx, scope: Scope, id: string, forUpdate = false): Promise<Row> {
  const params: unknown[] = [id];
  const where = ticketScope(ctx, scope, params);
  const r = await c.query(`SELECT t.* FROM gw.tickets t WHERE t.id = $1 AND ${where} ${forUpdate ? 'FOR UPDATE OF t' : ''}`, params);
  if (!r.rows.length) throw notFound('Ticket');
  return r.rows[0] as Row;
}

/** The SLA row that governs a ticket: the contract's own, else the standard one. */
async function slaTargets(c: pg.PoolClient, priority: string, contractId: string | null) {
  const r = await c.query(
    `SELECT id, response_hours, resolution_hours, coverage
       FROM gw.sla_priority_matrix
      WHERE priority = $1 AND (contract_id = $2 OR contract_id IS NULL) AND effective_from <= current_date
      ORDER BY (contract_id IS NULL), effective_from DESC
      LIMIT 1`, [priority, contractId]);
  const m = r.rows[0];
  if (!m) return { id: null, response: null, resolution: null, coverage: '8x5' as const };
  return {
    id: m.id as string,
    response: m.response_hours == null ? null : Number(m.response_hours),
    resolution: m.resolution_hours == null ? null : Number(m.resolution_hours),
    coverage: (String(m.coverage ?? '').trim() === '24x7' ? '24x7' : '8x5') as '8x5' | '24x7',
  };
}

async function sbuForTechnology(c: pg.PoolClient, technologyId: string): Promise<string | null> {
  const r = await c.query(
    `SELECT COALESCE(t.sbu_id, tc.sbu_id) AS sbu_id
       FROM gw.technologies t LEFT JOIN gw.technology_categories tc ON tc.id = t.category_id
      WHERE t.id = $1`, [technologyId]);
  return (r.rows[0]?.sbu_id as string | undefined) ?? null;
}

async function assertEngineer(c: pg.PoolClient, employeeId: string) {
  const r = await c.query(`SELECT 1 FROM gw.employees WHERE id = $1 AND is_active`, [employeeId]);
  if (!r.rows.length) throw badRequest('unknown_engineer', 'That engineer is not an active employee.');
}

async function assertBelongs(c: pg.PoolClient, table: 'customer_contacts' | 'contracts' | 'licences', id: string, customerId: string, what: string) {
  const r = await c.query(`SELECT 1 FROM gw.${table} WHERE id = $1 AND customer_id = $2`, [id, customerId]);
  if (!r.rows.length) throw badRequest('wrong_customer', `That ${what} does not belong to this customer.`);
}

/** In-scope work needs a contract that covers today; a lapsed or future one would hand out SLA the customer has not paid for. */
async function assertContractInForce(c: pg.PoolClient, id: string) {
  const r = await c.query(`SELECT contract_no, start_date::text AS s, end_date::text AS e, ${contractInForceSql('c')} AS ok
                             FROM gw.contracts c WHERE c.id = $1`, [id]);
  const row = r.rows[0];
  if (row && !row.ok) {
    throw gateBlocked(`${row.contract_no} does not cover today (it runs ${row.s} to ${row.e}). Pick the contract in force, or raise the ticket as chargeable.`);
  }
}

async function history(c: pg.PoolClient, ctx: AuthCtx, ticketId: string, from: string | null, to: string, remarks?: string | null) {
  await c.query(
    `INSERT INTO gw.ticket_status_history (ticket_id, from_status, to_status, remarks, changed_by) VALUES ($1,$2,$3,$4,$5)`,
    [ticketId, from, to, remarks ?? null, ctx.userId]);
}

/** Loads the full ticket view the detail screen needs. */
async function ticketDetail(ctx: AuthCtx, scope: Scope, id: string): Promise<Row> {
  const params: unknown[] = [id];
  const where = ticketScope(ctx, scope, params);
  const row = await q1(
    `SELECT t.*, cu.name AS customer_name, cu.customer_code, cu.account_manager_id,
            am.full_name AS account_manager_name,
            s.code AS sbu_code, s.name AS sbu_name,
            pe.full_name AS primary_engineer_name, se.full_name AS secondary_engineer_name,
            cc.full_name AS contact_name, cc.email AS contact_email, cc.phone AS contact_phone,
            ct.contract_no, ct.title AS contract_title, ct.end_date AS contract_end_date, ct.status AS contract_status,
            ct.coverage AS contract_coverage,
            li.licence_no, li.product_name AS licence_product, li.expiry_date AS licence_expiry,
            m.name AS manufacturer_name, m.support_portal, m.support_phone, m.support_email,
            p.name AS product_name, tech.name AS technology_name,
            pt.ticket_no AS parent_ticket_no,
            cb.display_name AS created_by_name
       FROM gw.tickets t
       JOIN gw.customers cu ON cu.id = t.customer_id
       JOIN gw.sbus s ON s.id = t.sbu_id
       LEFT JOIN gw.employees am ON am.id = cu.account_manager_id
       LEFT JOIN gw.employees pe ON pe.id = t.primary_engineer_id
       LEFT JOIN gw.employees se ON se.id = t.secondary_engineer_id
       LEFT JOIN gw.customer_contacts cc ON cc.id = t.contact_id
       LEFT JOIN gw.contracts ct ON ct.id = t.contract_id
       LEFT JOIN gw.licences li ON li.id = t.licence_id
       LEFT JOIN gw.manufacturers m ON m.id = t.manufacturer_id
       LEFT JOIN gw.products p ON p.id = t.product_id
       LEFT JOIN gw.technologies tech ON tech.id = t.technology_id
       LEFT JOIN gw.tickets pt ON pt.id = t.parent_ticket_id
       LEFT JOIN gw.users cb ON cb.id = t.created_by
      WHERE t.id = $1 AND ${where}`, params);
  if (!row) throw notFound('Ticket');

  const [engineers, watchers, links, children, comments, hist, tasks, worklogs, articles] = await Promise.all([
    q(`SELECT te.employee_id AS id, e.full_name FROM gw.ticket_engineers te JOIN gw.employees e ON e.id = te.employee_id
        WHERE te.ticket_id = $1 ORDER BY e.full_name`, [id]),
    q(`SELECT w.id, w.user_id, w.email, u.display_name FROM gw.ticket_watchers w LEFT JOIN gw.users u ON u.id = w.user_id
        WHERE w.ticket_id = $1 ORDER BY COALESCE(u.display_name, w.email)`, [id]),
    q(`SELECT l.linked_ticket_id AS id, t.ticket_no, t.subject, t.status FROM gw.ticket_links l
         JOIN gw.tickets t ON t.id = l.linked_ticket_id WHERE l.ticket_id = $1
       UNION
       SELECT l.ticket_id AS id, t.ticket_no, t.subject, t.status FROM gw.ticket_links l
         JOIN gw.tickets t ON t.id = l.ticket_id WHERE l.linked_ticket_id = $1`, [id]),
    q(`SELECT id, ticket_no, subject, status FROM gw.tickets WHERE parent_ticket_id = $1 ORDER BY created_at`, [id]),
    q(`SELECT c.id, c.body, c.is_internal, c.created_at, u.display_name AS author_name
         FROM gw.ticket_comments c LEFT JOIN gw.users u ON u.id = c.author_id
        WHERE c.ticket_id = $1 ORDER BY c.created_at`, [id]),
    q(`SELECT h.id, h.from_status, h.to_status, h.remarks, h.changed_at, u.display_name AS changed_by_name
         FROM gw.ticket_status_history h LEFT JOIN gw.users u ON u.id = h.changed_by
        WHERE h.ticket_id = $1 ORDER BY h.changed_at`, [id]),
    q(`SELECT tk.id, tk.title, tk.description, tk.assignee_id, e.full_name AS assignee_name, tk.sbu_id, s.code AS sbu_code,
              tk.priority, tk.status, tk.due_date::text AS due_date, tk.estimated_hours, tk.created_at,
              COALESCE((SELECT sum(w.duration_hours) FROM gw.ticket_worklogs w WHERE w.task_id = tk.id), 0) AS logged_hours
         FROM gw.ticket_tasks tk LEFT JOIN gw.employees e ON e.id = tk.assignee_id LEFT JOIN gw.sbus s ON s.id = tk.sbu_id
        WHERE tk.ticket_id = $1 ORDER BY tk.created_at`, [id]),
    q(`SELECT w.id, w.task_id, w.employee_id, e.full_name AS employee_name, w.work_date::text AS work_date,
              w.start_time::text AS start_time, w.end_time::text AS end_time, w.duration_hours, w.work_type,
              w.billable, w.description, w.corrects_id, w.created_at,
              EXISTS (SELECT 1 FROM gw.ticket_worklogs x WHERE x.corrects_id = w.id) AS corrected
         FROM gw.ticket_worklogs w JOIN gw.employees e ON e.id = w.employee_id
        WHERE w.ticket_id = $1 ORDER BY w.work_date, w.created_at`, [id]),
    q(`SELECT a.id, a.article_no, a.title, a.status FROM gw.kb_article_tickets k JOIN gw.kb_articles a ON a.id = k.article_id
        WHERE k.ticket_id = $1 ORDER BY a.title`, [id]),
  ]);

  const worked = worklogs.reduce((acc, w) => {
    const h = Number(w.duration_hours);
    acc.total += h; if (w.billable) acc.billable += h;
    return acc;
  }, { total: 0, billable: 0 });

  const out = await withSla(row);
  return {
    ...out,
    reported_at: row.reported_at, due_date: row.due_date ? String(row.due_date instanceof Date ? row.due_date.toISOString().slice(0, 10) : row.due_date) : null,
    engineers, watchers, links, children, comments, history: hist, tasks, worklogs, articles,
    hours: { total: Math.round(worked.total * 100) / 100, billable: Math.round(worked.billable * 100) / 100 },
  };
}

/* ───────────────────────── routes ───────────────────────── */

export async function ticketRoutes(app: FastifyInstance) {
  app.get('/api/v1/tickets/meta', async (req) => {
    require_(req.auth, 'tickets.view');
    return {
      data: {
        statuses: TICKET_STATUSES, pauseStatuses: PAUSE_STATUSES, closedStatuses: CLOSED_STATUSES,
        ticketTypes: TICKET_TYPES, sources: SOURCES, categories: CATEGORIES, supportTypes: SUPPORT_TYPES,
        modes: MODES, scopeTypes: SCOPE_TYPES, impacts: IMPACTS, urgencies: URGENCIES,
        priorities: PRIORITIES.map((p, i) => ({ code: p, label: ['Critical', 'High', 'Medium', 'Low'][i] })),
        levels: LEVELS, resolutionCodes: RESOLUTION_CODES, closureCodes: CLOSURE_CODES,
        workTypes: WORK_TYPES, taskStatuses: TASK_STATUSES,
      },
    };
  });

  /* ── list ── */
  app.get('/api/v1/tickets', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.view');
    const f = parse(listQuery, req.query);
    const params: unknown[] = [];
    const where: string[] = [ticketScope(ctx, scope, params)];
    const closed = `t.status IN ('Resolved','Closed','Cancelled')`;

    if (f.view === 'open' || f.view === 'breaching') where.push(`NOT ${closed}`);
    if (f.view === 'unassigned') where.push(`t.primary_engineer_id IS NULL`, `NOT ${closed}`);
    if (f.view === 'mine') {
      if (!ctx.employeeId) return { data: [], nextCursor: null };
      params.push(ctx.employeeId);
      const e = `$${params.length}`;
      where.push(`(t.primary_engineer_id = ${e} OR t.secondary_engineer_id = ${e}
                   OR EXISTS (SELECT 1 FROM gw.ticket_engineers te WHERE te.ticket_id = t.id AND te.employee_id = ${e}))`,
        `NOT ${closed}`);
    }
    if (f.status) {
      const list = f.status.split(',').map((s) => s.trim()).filter(Boolean);
      const bad = list.filter((s) => !(TICKET_STATUSES as readonly string[]).includes(s));
      if (bad.length) throw badRequest('bad_status', `Unknown status: ${bad.join(', ')}`);
      params.push(list); where.push(`t.status = ANY($${params.length}::text[])`);
    }
    if (f.priority) { params.push(f.priority); where.push(`t.priority = $${params.length}`); }
    if (f.sbuId) { params.push(f.sbuId); where.push(`t.sbu_id = $${params.length}`); }
    if (f.customerId) { params.push(f.customerId); where.push(`t.customer_id = $${params.length}`); }
    if (f.contractId) { params.push(f.contractId); where.push(`t.contract_id = $${params.length}`); }
    if (f.engineerId) {
      params.push(f.engineerId);
      where.push(`(t.primary_engineer_id = $${params.length}
                   OR EXISTS (SELECT 1 FROM gw.ticket_engineers te WHERE te.ticket_id = t.id AND te.employee_id = $${params.length}))`);
    }
    if (f.q) {
      params.push(likeTerm(f.q));
      where.push(`(t.ticket_no ILIKE $${params.length} OR t.subject ILIKE $${params.length} OR cu.name ILIKE $${params.length})`);
    }

    // "Breaching" is computed, not stored, so it cannot be paged in SQL: take
    // every open ticket in scope (bounded), compute both clocks, keep the ones
    // at risk and order by how little time is left.
    if (f.view === 'breaching') {
      const rows = await q(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE ${where.join(' AND ')} ORDER BY t.created_at LIMIT 1000`, params);
      const all = await Promise.all(rows.map(withSla));
      const risky = all.filter((r) => ['Breached', 'Approaching'].includes(r.sla.response.state) || ['Breached', 'Approaching'].includes(r.sla.resolution.state));
      const urgency = (r: Row) => Math.min(
        r.sla.resolution.targetHours ? r.sla.resolution.targetHours - r.sla.resolution.elapsedHours : 1e9,
        r.sla.response.targetHours && !r.first_response_at ? r.sla.response.targetHours - r.sla.response.elapsedHours : 1e9);
      risky.sort((a, b) => urgency(a) - urgency(b));
      return { data: risky.slice(0, f.limit), nextCursor: null };
    }

    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const order = f.view === 'all'
      ? 't.created_at DESC'
      : `CASE t.priority WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 WHEN 'P3' THEN 3 ELSE 4 END, t.created_at`;
    const rows = await q(
      `SELECT ${LIST_COLS} ${LIST_FROM} WHERE ${where.join(' AND ')}
        ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    const page = await Promise.all(rows.slice(0, f.limit).map(withSla));
    return { data: page, nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  /* ── the numbers across the top of the queue ── */
  app.get('/api/v1/tickets/summary', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.view');
    const params: unknown[] = [];
    const where = ticketScope(ctx, scope, params);
    const meIdx = ctx.employeeId ? (params.push(ctx.employeeId), params.length) : null;
    const counts = await q1(
      `SELECT count(*) FILTER (WHERE t.status NOT IN ('Resolved','Closed','Cancelled'))::int AS open,
              count(*) FILTER (WHERE t.status NOT IN ('Resolved','Closed','Cancelled') AND t.primary_engineer_id IS NULL)::int AS unassigned,
              count(*) FILTER (WHERE t.status IN ('On Hold','Pending Customer','Pending Vendor','Pending Internal Team'))::int AS waiting,
              count(*) FILTER (WHERE t.status NOT IN ('Resolved','Closed','Cancelled') AND t.priority = 'P1')::int AS p1_open,
              ${meIdx ? `count(*) FILTER (WHERE t.status NOT IN ('Resolved','Closed','Cancelled') AND t.primary_engineer_id = $${meIdx})::int` : '0'} AS mine,
              count(*) FILTER (WHERE t.resolved_at >= date_trunc('day', now()))::int AS resolved_today,
              count(*) FILTER (WHERE t.created_at >= date_trunc('day', now()))::int AS raised_today
         FROM gw.tickets t WHERE ${where}`, params);
    const bySbu = await q(
      `SELECT s.code, count(*)::int AS open FROM gw.tickets t JOIN gw.sbus s ON s.id = t.sbu_id
        WHERE ${where} AND t.status NOT IN ('Resolved','Closed','Cancelled') GROUP BY s.code ORDER BY s.code`, params.slice(0, meIdx ? params.length - 1 : params.length));
    const open = await q(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE ${where} AND t.status NOT IN ('Resolved','Closed','Cancelled') LIMIT 1000`,
      params.slice(0, meIdx ? params.length - 1 : params.length));
    let breached = 0; let approaching = 0;
    for (const r of open) {
      const s = await ticketSla(r as never);
      const st = [s.response.state, s.resolution.state];
      if (st.includes('Breached')) breached++;
      else if (st.includes('Approaching')) approaching++;
    }
    return { data: { ...counts, breached, approaching, bySbu } };
  });

  /* ── one ticket ── */
  app.get('/api/v1/tickets/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.view');
    const { id } = parse(idParam, req.params);
    return { data: await ticketDetail(ctx, scope, id) };
  });

  /* ── raise ── */
  app.post('/api/v1/tickets', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.create');
    const b = parse(createBody, req.body);
    if (!b.sbuId && !b.technologyId) throw badRequest('sbu_required', 'Choose the SBU that owns this ticket, or a technology so it can be routed.');

    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cust = (await c.query(`SELECT id, company_id FROM gw.customers WHERE id = $1 AND deleted_at IS NULL AND is_active`, [b.customerId])).rows[0];
      if (!cust) throw badRequest('unknown_customer', 'That customer does not exist or is inactive.');
      if (b.contactId) await assertBelongs(c, 'customer_contacts', b.contactId, b.customerId, 'contact');
      if (b.contractId) { await assertBelongs(c, 'contracts', b.contractId, b.customerId, 'contract'); await assertContractInForce(c, b.contractId); }
      if (b.licenceId) await assertBelongs(c, 'licences', b.licenceId, b.customerId, 'licence');
      for (const e of [b.primaryEngineerId, b.secondaryEngineerId, ...b.engineerIds]) if (e) await assertEngineer(c, e);

      const sbuId = b.sbuId ?? (b.technologyId ? await sbuForTechnology(c, b.technologyId) : null);
      if (!sbuId) throw badRequest('sbu_required', 'That technology is not mapped to an SBU. Choose the SBU yourself.');
      if (scope === 'S' && !ctx.sbuIds.includes(sbuId)) {
        throw forbidden('You can raise tickets only for your own SBU. Ask that SBU\'s head, or pick your SBU and add the other one as a sub-task.');
      }

      const priority = b.priority ?? derivePriority(b.impact, b.urgency);
      const sla = await slaTargets(c, priority, b.contractId ?? null);
      // A ticket with no contract behind it is chargeable unless someone says otherwise.
      const scopeType = b.scopeType ?? (b.contractId ? 'In-scope' : 'Chargeable');
      const status = b.primaryEngineerId ? 'Assigned' : 'New';
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'ticket', companyId, 'TKT');

      const ins = await c.query(
        `INSERT INTO gw.tickets
           (ticket_no, company_id, customer_id, contact_id, requester_name, requester_email, requester_phone,
            contract_id, licence_id, manufacturer_id, product_id, product_version, sbu_id, technology_id,
            ticket_type, source, category, subcategory, item, support_type, mode, scope_type, impact, urgency,
            priority, level, status, subject, description, internal_notes, primary_engineer_id, secondary_engineer_id,
            due_date, planned_effort_hours, parent_ticket_id, vendor_case_ref,
            sla_matrix_id, response_target_hours, resolution_target_hours, sla_coverage,
            reported_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,
                 $28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40, COALESCE($41::timestamptz, now()), $42, $42)
         RETURNING id`,
        [no, companyId, b.customerId, b.contactId ?? null, b.requesterName ?? null, b.requesterEmail ?? null,
         b.requesterPhone ?? null, b.contractId ?? null, b.licenceId ?? null, b.manufacturerId ?? null,
         b.productId ?? null, b.productVersion ?? null, sbuId, b.technologyId ?? null, b.ticketType, b.source,
         b.category, b.subcategory ?? null, b.item ?? null, b.supportType, b.mode, scopeType, b.impact, b.urgency,
         priority, b.level, status, b.subject, b.description, b.internalNotes ?? null, b.primaryEngineerId ?? null,
         b.secondaryEngineerId ?? null, b.dueDate ?? null, b.plannedEffortHours ?? null, b.parentTicketId ?? null,
         b.vendorCaseRef ?? null, sla.id, sla.response, sla.resolution, sla.coverage, b.reportedAt ?? null, ctx.userId]);
      const tid = ins.rows[0].id as string;
      for (const e of new Set(b.engineerIds)) {
        if (e === b.primaryEngineerId) continue;
        await c.query(`INSERT INTO gw.ticket_engineers (ticket_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [tid, e]);
      }
      for (const email of new Set(b.watcherEmails.map((x) => x.toLowerCase()))) {
        await c.query(`INSERT INTO gw.ticket_watchers (ticket_id, email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [tid, email]);
      }
      await history(c, ctx, tid, null, status, 'Ticket raised');
      await audit(c, ctx, { entityType: 'tickets', entityId: tid, action: 'create' });
      return tid;
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /* ── edit fields (status has its own route) ── */
  app.patch('/api/v1/tickets/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);

    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = await loadTicket(c, ctx, scope, id, true);
      if (Number(t.row_version) !== b.rowVersion) {
        throw conflict('stale', 'Someone else changed this ticket since you opened it. Reload it and make your change again.');
      }
      if (t.status === 'Closed' || t.status === 'Cancelled') {
        throw gateBlocked(`This ticket is ${t.status.toLowerCase()}. Reopen it first if there is more to do.`);
      }
      if (b.contactId) await assertBelongs(c, 'customer_contacts', b.contactId, t.customer_id, 'contact');
      if (b.contractId && b.contractId !== t.contract_id) { await assertBelongs(c, 'contracts', b.contractId, t.customer_id, 'contract'); await assertContractInForce(c, b.contractId); }
      if (b.licenceId) await assertBelongs(c, 'licences', b.licenceId, t.customer_id, 'licence');
      for (const e of [b.primaryEngineerId, b.secondaryEngineerId]) if (e) await assertEngineer(c, e);
      if (b.parentTicketId === id) throw badRequest('self_parent', 'A ticket cannot be its own parent.');

      const map: Record<string, string> = {
        contactId: 'contact_id', requesterName: 'requester_name', requesterEmail: 'requester_email',
        requesterPhone: 'requester_phone', contractId: 'contract_id', licenceId: 'licence_id',
        manufacturerId: 'manufacturer_id', productId: 'product_id', productVersion: 'product_version',
        sbuId: 'sbu_id', technologyId: 'technology_id', ticketType: 'ticket_type', source: 'source',
        category: 'category', subcategory: 'subcategory', item: 'item', supportType: 'support_type', mode: 'mode',
        scopeType: 'scope_type', impact: 'impact', urgency: 'urgency', priority: 'priority', level: 'level',
        subject: 'subject', description: 'description', internalNotes: 'internal_notes',
        primaryEngineerId: 'primary_engineer_id', secondaryEngineerId: 'secondary_engineer_id', dueDate: 'due_date',
        plannedEffortHours: 'planned_effort_hours', parentTicketId: 'parent_ticket_id', vendorCaseRef: 'vendor_case_ref',
      };
      const sets: string[] = []; const params: unknown[] = [];
      const set = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) set(col, v);
      }

      // Priority or contract changed: re-read the targets. The clocks keep
      // running from reported_at; only the goal posts move, and the history says so.
      const contractChanged = b.contractId !== undefined && b.contractId !== t.contract_id;
      if (b.priority !== undefined || contractChanged) {
        const pri = b.priority ?? t.priority;
        const sla = await slaTargets(c, pri, b.contractId !== undefined ? b.contractId : t.contract_id);
        set('sla_matrix_id', sla.id); set('response_target_hours', sla.response);
        set('resolution_target_hours', sla.resolution); set('sla_coverage', sla.coverage);
        if (b.priority && b.priority !== t.priority) {
          await c.query(`INSERT INTO gw.ticket_comments (ticket_id, is_internal, body, author_id) VALUES ($1,true,$2,$3)`,
            [id, `Priority changed ${t.priority} → ${b.priority}. SLA targets now ${sla.response ?? '—'} h response, ${sla.resolution ?? '—'} h resolution.`, ctx.userId]);
        }
      }

      // Assigning an engineer to a New/Open ticket is what Assigned means.
      if (b.primaryEngineerId && ['New', 'Open'].includes(t.status)) {
        set('status', 'Assigned');
        await history(c, ctx, id, t.status, 'Assigned', 'Engineer assigned');
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()', 'row_version = row_version + 1');
      params.push(ctx.userId); sets.push(`updated_by = $${params.length}`);
      params.push(id);
      await c.query(`UPDATE gw.tickets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }));
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /* ── move status ── */
  app.post('/api/v1/tickets/:id/status', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(statusBody, req.body);
    if (b.status === 'Cancelled') require_(ctx, 'tickets.approve');

    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = await loadTicket(c, ctx, scope, id, true);
      const from = t.status as string;
      const to = b.status;
      if (from === to) throw badRequest('same_status', `The ticket is already ${to}.`);
      if (from === 'Cancelled') throw gateBlocked('A cancelled ticket is final. Raise a new ticket if the issue is back.');
      if (from === 'Closed' && to !== 'Reopened') throw gateBlocked('A closed ticket can only be reopened.');
      if (to === 'Reopened' && !['Resolved', 'Closed'].includes(from)) throw gateBlocked('Only a resolved or closed ticket can be reopened.');
      if (to === 'Cancelled' && !b.remarks) throw badRequest('reason_required', 'Say why this ticket is being cancelled.');
      if (to === 'Reopened' && !b.remarks) throw badRequest('reason_required', 'Say why the ticket is being reopened.');
      if (to === 'Pending Vendor' && !(b.vendorCaseRef ?? t.vendor_case_ref)) {
        throw badRequest('vendor_case_required', 'Record the vendor\'s case number while the ticket waits on them, so anyone can chase it.');
      }

      const resolution = b.resolution ?? t.resolution;
      const resolutionCode = b.resolutionCode ?? t.resolution_code;
      if ((to === 'Resolved' || (to === 'Closed' && !t.resolved_at)) && (!resolution || !resolutionCode)) {
        throw badRequest('resolution_required', 'Write what fixed it and choose a resolution code before resolving.');
      }
      if (to === 'Closed' && !(b.closureCode ?? t.closure_code)) {
        throw badRequest('closure_required', 'Choose a closure code — how the customer confirmed, or why it closed without them.');
      }

      const sets: string[] = []; const params: unknown[] = [];
      const set = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
      const now = new Date();
      let pausedHours = Number(t.sla_paused_hours);
      let respondedAt: Date | null = t.first_response_at ? new Date(t.first_response_at) : null;

      // Leaving a pause: bank the paused time. Entering one: start the pause.
      if (isPause(from) && !isPause(to) && t.sla_paused_since) {
        pausedHours += await slaHoursBetween(new Date(t.sla_paused_since), now, t.sla_coverage);
        set('sla_paused_hours', pausedHours);
        set('sla_paused_since', null);
      }
      if (isPause(to) && !isPause(from)) set('sla_paused_since', now);

      // The customer heard from us. A move to On Hold is not a response.
      if (!respondedAt && ['In Progress', 'Resolved', 'Closed', 'Escalated'].includes(to)) {
        respondedAt = now;
        set('first_response_at', now);
      }

      if (to === 'Resolved' || (to === 'Closed' && !t.resolved_at)) {
        set('resolved_at', now); set('resolution', resolution); set('resolution_code', resolutionCode);
        // Judge both clocks at the moment they stop, so a later matrix edit cannot rewrite the record.
        const sla = await ticketSla({ ...t, resolved_at: now, first_response_at: respondedAt,
          sla_paused_since: null, sla_paused_hours: pausedHours } as never);
        set('resolution_breached', sla.resolution.met === false);
      }
      if (to === 'Closed') { set('closed_at', now); set('closure_code', b.closureCode ?? t.closure_code); }
      if (to === 'Cancelled') { set('closed_at', now); set('closure_code', 'Cancelled'); set('sla_paused_since', null); }
      if (to === 'Reopened') {
        // The time it sat resolved was not the engineer's to spend: it counts as paused.
        if (t.resolved_at) {
          pausedHours += await slaHoursBetween(new Date(t.resolved_at), now, t.sla_coverage);
          set('sla_paused_hours', pausedHours);
        }
        set('resolved_at', null); set('closed_at', null); set('closure_code', null); set('resolution_breached', false);
      }
      if (b.vendorCaseRef) set('vendor_case_ref', b.vendorCaseRef);
      if (!t.first_response_at && respondedAt) {
        const sla = await ticketSla({ ...t, first_response_at: respondedAt } as never);
        set('response_breached', sla.response.met === false);
      }

      // Whoever starts or finishes an unowned ticket becomes its engineer, so
      // every worked ticket has a name against it in reports.
      if (!t.primary_engineer_id && ctx.employeeId && ['In Progress', 'Resolved', 'Closed'].includes(to)) {
        set('primary_engineer_id', ctx.employeeId);
      }
      set('status', to);
      sets.push('updated_at = now()', 'row_version = row_version + 1');
      params.push(ctx.userId); sets.push(`updated_by = $${params.length}`);
      params.push(id);
      await c.query(`UPDATE gw.tickets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

      await history(c, ctx, id, from, to, b.remarks);
    }));
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /* ── comments ── */
  app.post('/api/v1/tickets/:id/comments', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(commentBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = await loadTicket(c, ctx, scope, id, true);
      if (t.status === 'Cancelled') throw gateBlocked('A cancelled ticket takes no more comments.');
      await c.query(`INSERT INTO gw.ticket_comments (ticket_id, is_internal, body, author_id) VALUES ($1,$2,$3,$4)`,
        [id, b.isInternal, b.body, ctx.userId]);
      // A reply to the customer is a response; an internal note is not.
      if (!b.isInternal && !t.first_response_at) {
        await c.query(`UPDATE gw.tickets SET first_response_at = now(), updated_at = now() WHERE id = $1`, [id]);
        const after = (await c.query(`SELECT * FROM gw.tickets WHERE id = $1`, [id])).rows[0];
        const sla = await ticketSla(after);
        await c.query(`UPDATE gw.tickets SET response_breached = $2 WHERE id = $1`, [id, sla.response.met === false]);
      }
      await c.query(`UPDATE gw.tickets SET updated_at = now() WHERE id = $1`, [id]);
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /* ── worklogs ── */
  app.post('/api/v1/tickets/:id/worklogs', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(worklogBody, req.body);
    const employeeId = b.employeeId ?? ctx.employeeId;
    if (!employeeId) throw badRequest('no_employee', 'Your login is not linked to an employee record, so time cannot be booked to you.');
    if (employeeId !== ctx.employeeId && !scopeFor(ctx, 'tickets.approve')) {
      throw forbidden('You can book only your own time. An SBU head can book time for an engineer.');
    }
    let hours = b.durationHours;
    if (b.startTime && b.endTime) {
      const [sh, sm] = b.startTime.split(':').map(Number); const [eh, em] = b.endTime.split(':').map(Number);
      const mins = eh * 60 + em - (sh * 60 + sm);
      if (mins <= 0) throw badRequest('bad_times', 'The end time is before the start time.');
      hours = Math.round((mins / 60) * 100) / 100;
    }
    if (!hours) throw badRequest('duration_required', 'Give the hours worked, or a start and end time.');
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = await loadTicket(c, ctx, scope, id);
      if (t.status === 'Cancelled') throw gateBlocked('Time cannot be booked to a cancelled ticket.');
      await assertEngineer(c, employeeId);
      if (b.taskId) {
        const ok = await c.query(`SELECT 1 FROM gw.ticket_tasks WHERE id = $1 AND ticket_id = $2`, [b.taskId, id]);
        if (!ok.rows.length) throw badRequest('wrong_task', 'That sub-task belongs to another ticket.');
      }
      await c.query(
        `INSERT INTO gw.ticket_worklogs (ticket_id, task_id, employee_id, work_date, start_time, end_time, duration_hours,
                                        work_type, billable, description, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, b.taskId ?? null, employeeId, b.workDate, b.startTime ?? null, b.endTime ?? null, hours, b.workType,
         b.billable, b.description, ctx.userId]);
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /**
   * A worklog is never edited: hours booked are billing evidence. A mistake
   * is reversed by an equal negative entry that points at the original.
   */
  app.post('/api/v1/ticket-worklogs/:id/reverse', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(worklogCorrectBody, req.body);
    const ticketId = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const w = (await c.query(`SELECT * FROM gw.ticket_worklogs WHERE id = $1`, [id])).rows[0];
      if (!w) throw notFound('Worklog');
      await loadTicket(c, ctx, scope, w.ticket_id);
      if (w.corrects_id) throw gateBlocked('That entry is itself a reversal.');
      if (w.employee_id !== ctx.employeeId && !scopeFor(ctx, 'tickets.approve')) {
        throw forbidden('Only the engineer who booked the time, or an SBU head, can reverse it.');
      }
      const done = await c.query(`SELECT 1 FROM gw.ticket_worklogs WHERE corrects_id = $1`, [id]);
      if (done.rows.length) throw gateBlocked('That entry has already been reversed.');
      await c.query(
        `INSERT INTO gw.ticket_worklogs (ticket_id, task_id, employee_id, work_date, duration_hours, work_type, billable,
                                        description, corrects_id, created_by)
         VALUES ($1,$2,$3, current_date, $4, 'Correction', $5, $6, $7, $8)`,
        [w.ticket_id, w.task_id, w.employee_id, -Number(w.duration_hours), w.billable, `Reversal: ${b.reason}`, id, ctx.userId]);
      return w.ticket_id as string;
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', ticketId) };
  });

  /* ── sub-tasks ── */
  app.post('/api/v1/tickets/:id/tasks', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(taskBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = await loadTicket(c, ctx, scope, id);
      if (isClosed(t.status)) throw gateBlocked(`This ticket is ${t.status.toLowerCase()}. Reopen it to add work.`);
      if (b.assigneeId) await assertEngineer(c, b.assigneeId);
      await c.query(
        `INSERT INTO gw.ticket_tasks (ticket_id, title, description, assignee_id, sbu_id, priority, due_date, estimated_hours, created_by)
         VALUES ($1,$2,$3,$4,COALESCE($5::uuid,$10::uuid),$6,$7,$8,$9)`,
        [id, b.title, b.description ?? null, b.assigneeId ?? null, b.sbuId ?? null, b.priority, b.dueDate ?? null,
         b.estimatedHours ?? null, ctx.userId, t.sbu_id]);
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  app.patch('/api/v1/ticket-tasks/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(taskPatch, req.body);
    const ticketId = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const tk = (await c.query(`SELECT * FROM gw.ticket_tasks WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!tk) throw notFound('Sub-task');
      await loadTicket(c, ctx, scope, tk.ticket_id);
      if (b.assigneeId) await assertEngineer(c, b.assigneeId);
      const map: Record<string, string> = { title: 'title', description: 'description', assigneeId: 'assignee_id',
        status: 'status', priority: 'priority', dueDate: 'due_date', estimatedHours: 'estimated_hours' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()'); params.push(id);
      await c.query(`UPDATE gw.ticket_tasks SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
      return tk.ticket_id as string;
    }));
    return { data: await ticketDetail(ctx, 'A', ticketId) };
  });

  /* ── engineers, watchers, links ── */
  app.post('/api/v1/tickets/:id/engineers', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const { employeeId } = parse(z.object({ employeeId: uuid }), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      await loadTicket(c, ctx, scope, id);
      await assertEngineer(c, employeeId);
      await c.query(`INSERT INTO gw.ticket_engineers (ticket_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, employeeId]);
      await audit(c, ctx, { entityType: 'tickets', entityId: id, action: 'update', field: 'engineers', newValue: `+${employeeId}` });
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  app.delete('/api/v1/tickets/:id/engineers/:employeeId', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id, employeeId } = parse(z.object({ id: uuid, employeeId: uuid }), req.params);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      await loadTicket(c, ctx, scope, id);
      await c.query(`DELETE FROM gw.ticket_engineers WHERE ticket_id = $1 AND employee_id = $2`, [id, employeeId]);
      await audit(c, ctx, { entityType: 'tickets', entityId: id, action: 'update', field: 'engineers', oldValue: employeeId });
    }));
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  app.post('/api/v1/tickets/:id/watchers', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(watcherBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      await loadTicket(c, ctx, scope, id);
      await c.query(`INSERT INTO gw.ticket_watchers (ticket_id, user_id, email) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, b.userId ?? null, b.email?.toLowerCase() ?? null]);
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  app.delete('/api/v1/ticket-watchers/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const ticketId = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const w = (await c.query(`SELECT ticket_id FROM gw.ticket_watchers WHERE id = $1`, [id])).rows[0];
      if (!w) throw notFound('Watcher');
      await loadTicket(c, ctx, scope, w.ticket_id);
      await c.query(`DELETE FROM gw.ticket_watchers WHERE id = $1`, [id]);
      return w.ticket_id as string;
    }));
    return { data: await ticketDetail(ctx, 'A', ticketId) };
  });

  app.post('/api/v1/tickets/:id/links', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id } = parse(idParam, req.params);
    const { ticketId } = parse(z.object({ ticketId: uuid }), req.body);
    if (ticketId === id) throw badRequest('self_link', 'A ticket cannot be linked to itself.');
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      await loadTicket(c, ctx, scope, id);
      const other = await c.query(`SELECT 1 FROM gw.tickets WHERE id = $1`, [ticketId]);
      if (!other.rows.length) throw notFound('Linked ticket');
      const exists = await c.query(
        `SELECT 1 FROM gw.ticket_links WHERE (ticket_id = $1 AND linked_ticket_id = $2) OR (ticket_id = $2 AND linked_ticket_id = $1)`, [id, ticketId]);
      if (!exists.rows.length) await c.query(`INSERT INTO gw.ticket_links (ticket_id, linked_ticket_id) VALUES ($1,$2)`, [id, ticketId]);
    }));
    reply.code(201);
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  app.delete('/api/v1/tickets/:id/links/:otherId', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'tickets.edit');
    const { id, otherId } = parse(z.object({ id: uuid, otherId: uuid }), req.params);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      await loadTicket(c, ctx, scope, id);
      await c.query(`DELETE FROM gw.ticket_links WHERE (ticket_id = $1 AND linked_ticket_id = $2) OR (ticket_id = $2 AND linked_ticket_id = $1)`, [id, otherId]);
    }));
    return { data: await ticketDetail(ctx, 'A', id) };
  });

  /* ── what a customer is entitled to, for the New ticket form ── */
  /**
   * Customer lookup for the service desk. An engineer's customer scope is
   * usually "own" (none), yet they must raise tickets for any customer, so this
   * returns only what identifies a customer — never credit, pricing or owner data.
   */
  app.get('/api/v1/service/customers', async (req) => {
    const ctx = req.auth;
    if (!scopeFor(ctx, 'tickets.create') && !scopeFor(ctx, 'contracts.create') && !scopeFor(ctx, 'licences.create')) {
      require_(ctx, 'tickets.create');
    }
    const f = parse(z.object({ q: z.string().trim().min(2).max(100), limit: limitQ }).passthrough(), req.query);
    const term = likeTerm(f.q);
    const rows = await q(
      `SELECT cu.id, cu.name, cu.customer_code, cu.location, cu.industry,
              EXISTS (SELECT 1 FROM gw.contracts c WHERE c.customer_id = cu.id AND ${contractInForceSql('c')}) AS has_contract
         FROM gw.customers cu
        WHERE cu.deleted_at IS NULL AND cu.is_active AND (cu.name ILIKE $1 OR cu.customer_code ILIKE $1)
        ORDER BY has_contract DESC, cu.name LIMIT $2`, [term, Math.min(f.limit, 30)]);
    return { data: rows, nextCursor: null };
  });

  app.get('/api/v1/customers/:id/service-entitlement', async (req) => {
    const ctx = req.auth;
    if (!scopeFor(ctx, 'tickets.create') && !scopeFor(ctx, 'contracts.view')) require_(ctx, 'tickets.create');
    const { id } = parse(idParam, req.params);
    const [contacts, contracts, licences, open] = await Promise.all([
      q(`SELECT id, full_name, designation, email, phone, is_primary FROM gw.customer_contacts
          WHERE customer_id = $1 AND is_active ORDER BY is_primary DESC, full_name`, [id]),
      q(`SELECT c.id, c.contract_no, c.title, c.start_date::text AS start_date, c.end_date::text AS end_date, c.status,
                c.coverage, bt.name AS business_type, s.code AS sbu_code,
                ${contractInForceSql('c')} AS in_force
           FROM gw.contracts c LEFT JOIN gw.business_types bt ON bt.id = c.business_type_id LEFT JOIN gw.sbus s ON s.id = c.sbu_id
          WHERE c.customer_id = $1 ORDER BY in_force DESC, c.end_date DESC`, [id]),
      q(`SELECT l.id, l.licence_no, l.product_name, l.edition, l.expiry_date::text AS expiry_date, l.status,
                l.manufacturer_id, l.product_id, m.name AS manufacturer_name
           FROM gw.licences l LEFT JOIN gw.manufacturers m ON m.id = l.manufacturer_id
          WHERE l.customer_id = $1 AND l.status = 'Active' ORDER BY l.product_name`, [id]),
      q(`SELECT t.id, t.ticket_no, t.subject, t.status, t.priority FROM gw.tickets t
          WHERE t.customer_id = $1 AND t.status NOT IN ('Resolved','Closed','Cancelled') ORDER BY t.created_at DESC LIMIT 10`, [id]),
    ]);
    return { data: { contacts, contracts, licences, openTickets: open } };
  });

  /* ── the SLA matrix the targets come from ── */
  app.get('/api/v1/sla/matrix', async (req) => {
    const ctx = req.auth;
    if (!scopeFor(ctx, 'tickets.view') && !scopeFor(ctx, 'contracts.view')) require_(ctx, 'tickets.view');
    const rows = await q(
      `SELECT m.id, m.contract_id, c.contract_no, m.priority, m.response_hours, m.resolution_hours, m.coverage,
              m.effective_from::text AS effective_from, cal.name AS calendar_name
         FROM gw.sla_priority_matrix m
         LEFT JOIN gw.contracts c ON c.id = m.contract_id
         LEFT JOIN gw.calendars cal ON cal.id = m.calendar_id
        ORDER BY m.contract_id NULLS FIRST, c.contract_no, m.priority, m.effective_from DESC`);
    return { data: rows };
  });

  /**
   * Changing a target is a commercial commitment, so it needs contracts.approve.
   * It never rewrites a row in place: a new row takes effect from today, and
   * tickets already raised keep the targets they were raised with.
   */
  app.post('/api/v1/sla/matrix', async (req, reply) => {
    const ctx = req.auth;
    require_(ctx, 'contracts.approve');
    const b = parse(z.object({
      contractId: uuid.nullish(),
      priority: z.enum(PRIORITIES),
      responseHours: z.number().positive().max(10_000),
      resolutionHours: z.number().positive().max(100_000).nullish(),
      coverage: z.enum(['8x5', '24x7']),
    }), req.body);
    if (b.resolutionHours != null && b.resolutionHours < b.responseHours) {
      throw badRequest('bad_targets', 'The resolution target cannot be shorter than the response target.');
    }
    const row = await guard(() => tx(txCtx(ctx, 'A'), async (c) => {
      const cal = (await c.query(`SELECT id FROM gw.calendars WHERE name = $1`, [config.defaultCalendar])).rows[0];
      // The unique key includes contract_id, and NULLs never collide, so the
      // standard matrix would silently gain duplicates on a same-day edit.
      // Update today's row if there is one; otherwise add one.
      const upd = await c.query(
        `UPDATE gw.sla_priority_matrix SET response_hours = $3, resolution_hours = $4, coverage = $5
          WHERE contract_id IS NOT DISTINCT FROM $1 AND priority = $2 AND effective_from = current_date
          RETURNING *`,
        [b.contractId ?? null, b.priority, b.responseHours, b.resolutionHours ?? null, b.coverage]);
      const r = upd.rows.length ? upd : await c.query(
        `INSERT INTO gw.sla_priority_matrix (contract_id, priority, response_hours, resolution_hours, coverage, calendar_id, effective_from)
         VALUES ($1,$2,$3,$4,$5,$6, current_date) RETURNING *`,
        [b.contractId ?? null, b.priority, b.responseHours, b.resolutionHours ?? null, b.coverage, cal?.id ?? null]);
      await audit(c, ctx, { entityType: 'sla_priority_matrix', entityId: r.rows[0].id, action: 'update',
        reason: `${b.priority}: ${b.responseHours} h response, ${b.resolutionHours ?? '—'} h resolution, ${b.coverage}` });
      return r.rows[0];
    }));
    reply.code(201);
    return { data: row };
  });
}
