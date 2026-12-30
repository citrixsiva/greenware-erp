/**
 * Projects: from an approved order to the customer's sign-off.
 *
 * A project is opened on an approved OPR. It carries a baseline (dates and
 * agreed days) that only ever gains versions, a team, milestones (some of
 * which bill), tasks, and timesheets — the only source of consumed days.
 * Closing needs the customer's sign-off on record, or an override that the
 * decision of 14 Sep 2026 gives to Siva or Chockas alone (signoff.approve).
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { q, q1, tx } from '../core/db.js';
import type { Row } from '../core/db.js';
import { mask, require_, scopeFor } from '../core/rbac.js';
import { audit } from '../core/audit.js';
import { badRequest, conflict, forbidden, gateBlocked, notFound } from '../core/errors.js';
import { nextNumber } from '../core/numbering.js';
import { config } from '../core/config.js';
import type { AuthCtx, Scope } from '../core/types.js';
import {
  cursorQ, decodeCursor, encodeCursor, guard, idParam, isoDate, likeTerm, limitQ, longText, parse, text, txCtx, uuid,
} from './_service-shared.js';

export const PROJECT_STATUSES = ['Created', 'Planning', 'ReadyToStart', 'InProgress', 'OnHold', 'Delayed',
  'ReadyForSignoff', 'SignedOff', 'Completed', 'Cancelled'] as const;
const ACTIVE = ['Created', 'Planning', 'ReadyToStart', 'InProgress', 'OnHold', 'Delayed', 'ReadyForSignoff'];
const TASK_STATUSES = ['NotStarted', 'Planned', 'InProgress', 'OnHold', 'Completed', 'Delayed', 'Cancelled'] as const;
const RAG = ['Green', 'Amber', 'Red'] as const;

/** Allowed moves. SignedOff only comes from recording a sign-off; Completed from SignedOff or an override. */
export function canMove(from: string, to: string): boolean {
  if (from === to) return false;
  if (from === 'Cancelled' || from === 'Completed') return false;
  if (to === 'SignedOff') return false;
  if (to === 'Completed') return from === 'SignedOff';
  if (to === 'Cancelled') return from !== 'SignedOff';
  if (from === 'SignedOff') return false;
  if (to === 'Created') return false;
  return ACTIVE.includes(to);
}

const dubaiToday = () => new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);

async function companyIdFor(c: pg.PoolClient): Promise<string> {
  const r = await c.query(`SELECT id FROM gw.companies WHERE code = $1 AND is_active`, [config.companyCode]);
  if (!r.rows.length) throw badRequest('no_company', `Company ${config.companyCode} is not set up.`);
  return r.rows[0].id as string;
}

/** Who sees which projects: everyone involved, the SBU for SBU scope, everyone for A. */
export function projectScope(ctx: AuthCtx, scope: Scope, params: unknown[], a = 'p'): string {
  if (scope === 'A' || scope === 'D') return 'TRUE';
  const parts: string[] = [];
  if (ctx.employeeId) {
    params.push(ctx.employeeId); const e = `$${params.length}`;
    parts.push(`${e} IN (${a}.project_manager_id, ${a}.project_coordinator_id, ${a}.team_lead_id, ${a}.escalation_manager_id, ${a}.account_manager_id)`);
    parts.push(`EXISTS (SELECT 1 FROM gw.project_resources r WHERE r.project_id = ${a}.id AND r.employee_id = ${e})`);
    parts.push(`EXISTS (SELECT 1 FROM gw.project_tasks t WHERE t.project_id = ${a}.id AND t.assigned_to = ${e})`);
  }
  if ((scope === 'S' || scope === 'T') && ctx.sbuIds.length) {
    params.push(ctx.sbuIds); parts.push(`${a}.sbu_id = ANY($${params.length}::uuid[])`);
  }
  return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
}

async function loadProject(c: pg.PoolClient, ctx: AuthCtx, scope: Scope, id: string, lock = false): Promise<Row> {
  const params: unknown[] = [id];
  const r = await c.query(`SELECT p.* FROM gw.projects p WHERE p.id = $1 AND ${projectScope(ctx, scope, params)} ${lock ? 'FOR UPDATE OF p' : ''}`, params);
  if (!r.rows.length) throw notFound('Project');
  return r.rows[0] as Row;
}

const isManager = (ctx: AuthCtx, p: Row) => !!ctx.employeeId && [p.project_manager_id, p.project_coordinator_id, p.team_lead_id].includes(ctx.employeeId);

async function statusHistory(c: pg.PoolClient, ctx: AuthCtx, projectId: string, from: string | null, to: string, remarks?: string | null) {
  await c.query(`INSERT INTO gw.project_status_history (project_id, from_status, to_status, remarks, changed_by)
                 VALUES ($1, $2::gw.project_status, $3::gw.project_status, $4, $5)`, [projectId, from, to, remarks ?? null, ctx.userId]);
}

const LIST_COLS = `p.id, p.project_no, p.gt_number, p.name, p.status, p.rag_status, p.customer_id, cu.name AS customer_name,
  p.customer_po_id, po.po_ref, po.gt_number AS opr_number, po.customer_po_number, p.sbu_id, s.code AS sbu_code,
  p.project_manager_id, pm.full_name AS project_manager_name, p.account_manager_id, am.full_name AS account_manager_name,
  p.actual_start_date::text AS actual_start_date, p.actual_end_date::text AS actual_end_date,
  b.estimated_start_date::text AS planned_start, b.estimated_end_date::text AS planned_end, b.agreed_days::float8 AS agreed_days,
  b.version_no AS baseline_version,
  COALESCE((SELECT sum(t.weight * t.pct_complete) / NULLIF(sum(t.weight), 0) FROM gw.project_tasks t
             WHERE t.project_id = p.id AND t.status <> 'Cancelled'), 0)::float8 AS pct_complete,
  COALESCE((SELECT sum(te.days) FROM gw.timesheet_entries te WHERE te.project_id = p.id AND te.withdrawn_at IS NULL
             AND te.rejected_at IS NULL), 0)::float8 AS consumed_days,
  COALESCE((SELECT sum(te.days) FROM gw.timesheet_entries te WHERE te.project_id = p.id AND te.withdrawn_at IS NULL
             AND te.rejected_at IS NULL AND te.approved_at IS NULL), 0)::float8 AS pending_days,
  (SELECT count(*)::int FROM gw.project_tasks t WHERE t.project_id = p.id AND t.status NOT IN ('Completed','Cancelled')
     AND t.due_date < current_date) AS overdue_tasks,
  (SELECT json_build_object('name', m.name, 'due_date', m.due_date) FROM gw.milestones m
    WHERE m.project_id = p.id AND m.completed_date IS NULL ORDER BY m.due_date NULLS LAST, m.sort_order LIMIT 1) AS next_milestone,
  (b.estimated_end_date < current_date AND p.status NOT IN ('SignedOff','Completed','Cancelled')) AS overdue,
  p.created_at, p.row_version`;
const LIST_FROM = `FROM gw.projects p
  JOIN gw.customers cu ON cu.id = p.customer_id
  JOIN gw.customer_pos po ON po.id = p.customer_po_id
  LEFT JOIN gw.sbus s ON s.id = p.sbu_id
  LEFT JOIN gw.employees pm ON pm.id = p.project_manager_id
  LEFT JOIN gw.employees am ON am.id = p.account_manager_id
  LEFT JOIN gw.project_baselines b ON b.project_id = p.id AND b.is_current`;

/* ───────────────────────── schemas ───────────────────────── */

const milestoneIn = z.object({
  name: text(), dueDate: isoDate.nullish(), isBillingMilestone: z.boolean().default(false),
  billingPct: z.number().min(0).max(100).nullish(), description: longText.nullish(),
});
const createBody = z.object({
  customerPoId: uuid,
  name: text().optional(),
  sbuId: uuid.nullish(),
  projectManagerId: uuid,
  projectCoordinatorId: uuid.nullish(),
  teamLeadId: uuid.nullish(),
  escalationManagerId: uuid.nullish(),
  startDate: isoDate,
  endDate: isoDate,
  agreedDays: z.number().positive().max(100_000),
  description: longText.nullish(),
  milestones: z.array(milestoneIn).max(50).default([]),
}).strict();
const patchBody = z.object({
  name: text().optional(), sbuId: uuid.nullish(), projectManagerId: uuid.optional(), projectCoordinatorId: uuid.nullish(),
  teamLeadId: uuid.nullish(), escalationManagerId: uuid.nullish(), description: longText.nullish(),
  salesRemarks: longText.nullish(), technicalRemarks: longText.nullish(), pmRemarks: longText.nullish(),
  rowVersion: z.number().int().positive(),
}).strict();
const taskIn = z.object({
  name: text(), description: longText.nullish(), milestoneId: uuid.nullish(), assignedTo: uuid.nullish(), sbuId: uuid.nullish(),
  startDate: isoDate.nullish(), dueDate: isoDate.nullish(), estimatedDays: z.number().min(0).max(10_000).nullish(),
  weight: z.number().positive().max(100).default(1), priority: z.enum(['Low', 'Medium', 'High', 'Critical']).nullish(),
}).strict();
const taskPatch = z.object({
  name: text().optional(), description: longText.nullish(), milestoneId: uuid.nullish(), assignedTo: uuid.nullish(), sbuId: uuid.nullish(),
  startDate: isoDate.nullish(), dueDate: isoDate.nullish(), estimatedDays: z.number().min(0).max(10_000).nullish(),
  weight: z.number().positive().max(100).optional(), priority: z.enum(['Low', 'Medium', 'High', 'Critical']).nullish(),
  status: z.enum(TASK_STATUSES).optional(), pctComplete: z.number().min(0).max(100).optional(), remarks: longText.nullish(),
}).strict();
const timeIn = z.object({
  projectId: uuid, taskId: uuid.nullish(), workDate: isoDate, hours: z.number().positive().max(24),
  isBillable: z.boolean().default(true), mode: z.enum(['Onsite', 'Remote', 'Hybrid']).nullish(), notes: longText.nullish(),
}).strict();

/* ───────────────────────── routes ───────────────────────── */

export async function projectRoutes(app: FastifyInstance) {
  /**
   * Approved orders a project can be opened on: the PMs' intake queue.
   * Identifying fields only — no cost or margin — so a PM who cannot open
   * the order itself can still pick it up.
   */
  app.get('/api/v1/projects/openable', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.create');
    const params: unknown[] = [];
    const where = [`po.status = 'Approved'`];
    if (scope === 'S' || scope === 'T') {
      params.push(ctx.sbuIds);
      where.push(`(e.primary_sbu_id = ANY($1::uuid[]) OR EXISTS (SELECT 1 FROM gw.customer_po_lines l WHERE l.customer_po_id = po.id AND l.sbu_id = ANY($1::uuid[])))`);
    }
    const rows = await q(
      `SELECT po.id, po.gt_number, po.po_ref, po.customer_po_number, cu.name AS customer_name, e.title AS enquiry_title, e.enquiry_no,
              po.decided_at, e.primary_sbu_id, s.code AS sbu_code,
              (SELECT count(*)::int FROM gw.projects x WHERE x.customer_po_id = po.id AND x.status <> 'Cancelled') AS project_count
         FROM gw.customer_pos po JOIN gw.customers cu ON cu.id = po.customer_id JOIN gw.enquiries e ON e.id = po.enquiry_id
         LEFT JOIN gw.sbus s ON s.id = e.primary_sbu_id
        WHERE ${where.join(' AND ')} ORDER BY (SELECT count(*) FROM gw.projects x WHERE x.customer_po_id = po.id) , po.decided_at DESC LIMIT 200`, params);
    return { data: rows };
  });

  app.get('/api/v1/projects/summary', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.view');
    const params: unknown[] = [];
    const sc = projectScope(ctx, scope, params);
    const r = await q1(
      `SELECT count(*) FILTER (WHERE p.status NOT IN ('SignedOff','Completed','Cancelled'))::int AS active,
              count(*) FILTER (WHERE p.rag_status = 'Red' AND p.status NOT IN ('Completed','Cancelled'))::int AS red,
              count(*) FILTER (WHERE b.estimated_end_date < current_date AND p.status NOT IN ('SignedOff','Completed','Cancelled'))::int AS overdue,
              count(*) FILTER (WHERE p.status = 'ReadyForSignoff')::int AS awaiting_signoff,
              (SELECT count(*)::int FROM gw.customer_pos po WHERE po.status = 'Approved'
                  AND NOT EXISTS (SELECT 1 FROM gw.projects x WHERE x.customer_po_id = po.id)) AS orders_without_project
         FROM gw.projects p LEFT JOIN gw.project_baselines b ON b.project_id = p.id AND b.is_current WHERE ${sc}`, params);
    return { data: r };
  });

  app.get('/api/v1/projects', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.view');
    const f = parse(z.object({
      view: z.enum(['active', 'mine', 'closed', 'all']).default('active'),
      status: z.enum(PROJECT_STATUSES).optional(), sbuId: uuid.optional(), q: z.string().trim().min(1).max(100).optional(),
      limit: limitQ, cursor: cursorQ,
    }), req.query);
    const params: unknown[] = [];
    const where = [projectScope(ctx, scope, params)];
    if (f.view === 'active') where.push(`p.status NOT IN ('SignedOff','Completed','Cancelled')`);
    if (f.view === 'closed') where.push(`p.status IN ('SignedOff','Completed','Cancelled')`);
    if (f.view === 'mine') {
      params.push(ctx.employeeId); const e = `$${params.length}`;
      where.push(`(${e} IN (p.project_manager_id, p.project_coordinator_id, p.team_lead_id)
                   OR EXISTS (SELECT 1 FROM gw.project_resources r WHERE r.project_id = p.id AND r.employee_id = ${e})
                   OR EXISTS (SELECT 1 FROM gw.project_tasks t WHERE t.project_id = p.id AND t.assigned_to = ${e}))`);
    }
    if (f.status) { params.push(f.status); where.push(`p.status = $${params.length}::gw.project_status`); }
    if (f.sbuId) { params.push(f.sbuId); where.push(`p.sbu_id = $${params.length}`); }
    if (f.q) {
      params.push(likeTerm(f.q));
      where.push(`(p.project_no ILIKE $${params.length} OR p.name ILIKE $${params.length} OR cu.name ILIKE $${params.length}
                   OR po.gt_number ILIKE $${params.length} OR p.gt_number ILIKE $${params.length})`);
    }
    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const rows = await q(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE ${where.join(' AND ')}
      ORDER BY CASE p.rag_status WHEN 'Red' THEN 0 WHEN 'Amber' THEN 1 ELSE 2 END, b.estimated_end_date NULLS LAST, p.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    return { data: rows.slice(0, f.limit), nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  app.get('/api/v1/projects/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.view');
    const { id } = parse(idParam, req.params);
    const params: unknown[] = [id];
    const row = await q1(`SELECT ${LIST_COLS}, p.description, p.sales_remarks, p.technical_remarks, p.pm_remarks,
                                 p.project_coordinator_id, pc.full_name AS project_coordinator_name, p.team_lead_id, tl.full_name AS team_lead_name,
                                 p.escalation_manager_id, em.full_name AS escalation_manager_name, p.signoff_id, p.closure_override_id,
                                 p.sow_version_id, po.currency, po.net_value AS order_value, po.booked_margin_pct
                            ${LIST_FROM}
                            LEFT JOIN gw.employees pc ON pc.id = p.project_coordinator_id
                            LEFT JOIN gw.employees tl ON tl.id = p.team_lead_id
                            LEFT JOIN gw.employees em ON em.id = p.escalation_manager_id
                           WHERE p.id = $1 AND ${projectScope(ctx, scope, params)}`, params);
    if (!row) throw notFound('Project');
    const [baselines, team, milestones, tasks, people, recent, updates, hist, signoff, sow] = await Promise.all([
      q(`SELECT b.id, b.version_no, b.estimated_start_date::text AS start_date, b.estimated_end_date::text AS end_date,
                b.agreed_days::float8 AS agreed_days, b.is_current, b.created_at, u.display_name AS created_by_name
           FROM gw.project_baselines b LEFT JOIN gw.users u ON u.id = b.created_by WHERE b.project_id = $1 ORDER BY b.version_no DESC`, [id]),
      q(`SELECT r.id, r.employee_id, e.full_name, r.role_name, r.allocated_days::float8 AS allocated_days,
                r.allocated_from::text AS allocated_from, r.allocated_to::text AS allocated_to,
                COALESCE((SELECT sum(te.days) FROM gw.timesheet_entries te WHERE te.project_id = r.project_id AND te.employee_id = r.employee_id
                           AND te.withdrawn_at IS NULL AND te.rejected_at IS NULL), 0)::float8 AS consumed_days
           FROM gw.project_resources r JOIN gw.employees e ON e.id = r.employee_id WHERE r.project_id = $1 ORDER BY e.full_name`, [id]),
      q(`SELECT m.id, m.name, m.description, m.due_date::text AS due_date, m.completed_date::text AS completed_date,
                m.is_billing_milestone, m.billing_pct::float8 AS billing_pct, m.sort_order,
                (SELECT count(*)::int FROM gw.project_tasks t WHERE t.milestone_id = m.id AND t.status <> 'Cancelled') AS task_count,
                (SELECT count(*)::int FROM gw.project_tasks t WHERE t.milestone_id = m.id AND t.status = 'Completed') AS done_count
           FROM gw.milestones m WHERE m.project_id = $1 ORDER BY m.sort_order NULLS LAST, m.due_date NULLS LAST`, [id]),
      q(`SELECT t.id, t.task_no, t.name, t.description, t.milestone_id, t.assigned_to, e.full_name AS assignee_name, t.sbu_id, s.code AS sbu_code,
                t.start_date::text AS start_date, t.due_date::text AS due_date, t.completed_date::text AS completed_date,
                t.estimated_days::float8 AS estimated_days, t.weight::float8 AS weight, t.pct_complete::float8 AS pct_complete,
                t.priority, t.status, t.remarks,
                COALESCE((SELECT sum(te.days) FROM gw.timesheet_entries te WHERE te.task_id = t.id AND te.withdrawn_at IS NULL
                           AND te.rejected_at IS NULL), 0)::float8 AS consumed_days,
                (t.due_date < current_date AND t.status NOT IN ('Completed','Cancelled')) AS overdue
           FROM gw.project_tasks t LEFT JOIN gw.employees e ON e.id = t.assigned_to LEFT JOIN gw.sbus s ON s.id = t.sbu_id
          WHERE t.project_id = $1 ORDER BY t.due_date NULLS LAST, t.task_no`, [id]),
      q(`SELECT te.employee_id, e.full_name, sum(te.days)::float8 AS days,
                sum(te.days) FILTER (WHERE te.approved_at IS NOT NULL)::float8 AS approved_days,
                sum(te.days) FILTER (WHERE te.is_billable)::float8 AS billable_days
           FROM gw.timesheet_entries te JOIN gw.employees e ON e.id = te.employee_id
          WHERE te.project_id = $1 AND te.withdrawn_at IS NULL AND te.rejected_at IS NULL GROUP BY te.employee_id, e.full_name ORDER BY days DESC`, [id]),
      q(`SELECT te.id, te.employee_id, e.full_name, te.task_id, t.task_no, te.work_date::text AS work_date, te.hours::float8 AS hours,
                te.is_billable, te.mode, te.notes, te.approved_at, te.rejected_at, te.reject_reason
           FROM gw.timesheet_entries te JOIN gw.employees e ON e.id = te.employee_id LEFT JOIN gw.project_tasks t ON t.id = te.task_id
          WHERE te.project_id = $1 AND te.withdrawn_at IS NULL ORDER BY te.work_date DESC, te.created_at DESC LIMIT 100`, [id]),
      q(`SELECT pu.id, pu.rag_status, pu.summary, pu.next_steps, pu.risks, pu.created_at, u.display_name AS created_by_name
           FROM gw.project_updates pu LEFT JOIN gw.users u ON u.id = pu.created_by WHERE pu.project_id = $1 ORDER BY pu.created_at DESC LIMIT 30`, [id]),
      q(`SELECT h.id, h.from_status, h.to_status, h.remarks, h.changed_at, u.display_name AS changed_by_name
           FROM gw.project_status_history h LEFT JOIN gw.users u ON u.id = h.changed_by WHERE h.project_id = $1 ORDER BY h.changed_at`, [id]),
      row.signoff_id ? q1(`SELECT so.id, so.signoff_date::text AS signoff_date, so.signed_by_name, so.remarks, so.recorded_at, u.display_name AS recorded_by_name
                             FROM gw.signoffs so LEFT JOIN gw.users u ON u.id = so.recorded_by WHERE so.id = $1`, [row.signoff_id]) : Promise.resolve(null),
      q1(`SELECT id, version_no, scope, deliverables, exclusions, assumptions, acceptance_criteria FROM gw.sow_versions WHERE id = $1`, [row.sow_version_id]),
    ]);
    const mgr = isManager(ctx, row);
    const editScope = scopeFor(ctx, 'projects.edit');
    const canEdit = !!editScope && (editScope === 'A' || editScope === 'S' || mgr) && !['Completed', 'Cancelled'].includes(row.status);
    const out = mask(ctx, 'customer_pos', { ...row, booked_margin_pct: row.booked_margin_pct }, false);
    return { data: {
      ...out, baselines, team, milestones, tasks, timesheetByPerson: people, recentTime: recent, updates, history: hist, signoff, sow,
      can: {
        edit: canEdit,
        approveTime: !!scopeFor(ctx, 'projects.approve') && (scopeFor(ctx, 'projects.approve') !== 'O' || mgr),
        signoff: !!scopeFor(ctx, 'signoff.create') && ['ReadyForSignoff', 'InProgress', 'Delayed', 'OnHold'].includes(row.status),
        override: !!scopeFor(ctx, 'signoff.approve') && ACTIVE.includes(row.status),
        logTime: !['Completed', 'Cancelled'].includes(row.status),
      },
    } };
  });

  /** Open a project on an approved order. */
  app.post('/api/v1/projects', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.create');
    const b = parse(createBody, req.body);
    if (b.endDate < b.startDate) throw badRequest('bad_dates', 'The project must end after it starts.');
    const billing = b.milestones.filter((m) => m.isBillingMilestone).reduce((s, m) => s + (m.billingPct ?? 0), 0);
    if (billing > 100.0001) throw badRequest('billing_over_100', `Billing milestones add up to ${billing}%. They cannot exceed 100%.`);
    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const po = (await c.query(
        `SELECT po.*, e.title AS enquiry_title, e.primary_sbu_id FROM gw.customer_pos po JOIN gw.enquiries e ON e.id = po.enquiry_id
          WHERE po.id = $1 FOR UPDATE OF po`, [b.customerPoId])).rows[0] as Row | undefined;
      if (!po) throw notFound('Order');
      if (po.status !== 'Approved') throw gateBlocked(`A project opens on an approved OPR. This order is ${po.status.toLowerCase()}.`);
      const sbuId = b.sbuId ?? po.primary_sbu_id ?? null;
      if (scope === 'S' && sbuId && !ctx.sbuIds.includes(sbuId)) throw forbidden('You can open projects only for your own SBU.');
      if (scope === 'O' && b.projectManagerId !== ctx.employeeId) throw forbidden('You can open a project only with yourself as its project manager.');
      const pm = await c.query(`SELECT 1 FROM gw.employees WHERE id = $1 AND is_active`, [b.projectManagerId]);
      if (!pm.rows.length) throw badRequest('unknown_employee', 'That project manager is not an active employee.');
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'project', companyId, 'PRJ', 5);
      const ins = await c.query(
        `INSERT INTO gw.projects (project_no, gt_number, company_id, customer_po_id, sow_version_id, customer_id, end_customer_name, name,
            sbu_id, account_manager_id, project_manager_id, project_coordinator_id, team_lead_id, escalation_manager_id, status,
            description, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'Created',$15,$16,$16) RETURNING id`,
        [no, po.gt_number, companyId, po.id, po.sow_version_id, po.customer_id, po.end_customer_name, b.name ?? po.enquiry_title, sbuId,
         po.account_manager_id, b.projectManagerId, b.projectCoordinatorId ?? null, b.teamLeadId ?? null, b.escalationManagerId ?? null,
         b.description ?? null, ctx.userId]);
      const pid = ins.rows[0].id as string;
      await c.query(
        `INSERT INTO gw.project_baselines (project_id, version_no, estimated_start_date, estimated_end_date, agreed_days, is_current, created_by)
         VALUES ($1, 1, $2, $3, $4, true, $5)`, [pid, b.startDate, b.endDate, b.agreedDays, ctx.userId]);
      for (const [i, m] of b.milestones.entries()) {
        await c.query(`INSERT INTO gw.milestones (project_id, name, description, due_date, is_billing_milestone, billing_pct, sort_order)
                       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [pid, m.name, m.description ?? null, m.dueDate ?? null, m.isBillingMilestone,
                       m.isBillingMilestone ? (m.billingPct ?? null) : null, i + 1]);
      }
      await c.query(`INSERT INTO gw.project_resources (project_id, employee_id, role_name, allocated_from) VALUES ($1,$2,'Project manager',$3)
                     ON CONFLICT DO NOTHING`, [pid, b.projectManagerId, b.startDate]);
      await statusHistory(c, ctx, pid, null, 'Created', `Opened on OPR ${po.gt_number}`);
      await audit(c, ctx, { entityType: 'projects', entityId: pid, action: 'create', reason: `OPR ${po.gt_number}` });
      return pid;
    }));
    reply.code(201);
    return { data: await q1(`SELECT ${LIST_COLS} ${LIST_FROM} WHERE p.id = $1`, [id]) };
  });

  app.patch('/api/v1/projects/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager, coordinator or team lead can change this project.');
      if (['Completed', 'Cancelled'].includes(p.status)) throw gateBlocked(`A ${p.status.toLowerCase()} project cannot be changed.`);
      if (Number(p.row_version) !== b.rowVersion) throw conflict('stale', 'Someone else changed this project. Reload it and try again.');
      const map: Record<string, string> = { name: 'name', sbuId: 'sbu_id', projectManagerId: 'project_manager_id', projectCoordinatorId: 'project_coordinator_id',
        teamLeadId: 'team_lead_id', escalationManagerId: 'escalation_manager_id', description: 'description', salesRemarks: 'sales_remarks',
        technicalRemarks: 'technical_remarks', pmRemarks: 'pm_remarks' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      params.push(ctx.userId); sets.push(`updated_by = $${params.length}`, 'updated_at = now()', 'row_version = row_version + 1');
      params.push(id);
      await c.query(`UPDATE gw.projects SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/projects/:id/status', async (req) => {
    const ctx = req.auth;
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ status: z.enum(PROJECT_STATUSES), remarks: longText.nullish(), override: z.boolean().optional() }).strict(), req.body);
    const overriding = b.status === 'Completed' && !!b.override;
    // Closing without sign-off is its own right (signoff.approve: Siva or Chockas), not an edit of the project.
    const scope = overriding ? (require_(ctx, 'signoff.approve'), require_(ctx, 'projects.view')) : require_(ctx, 'projects.edit');
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (!overriding && scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager, coordinator or team lead can move this project.');
      const remarks = b.remarks?.trim() || null;
      // Closing without the customer's sign-off: Siva or Chockas only, with a reason.
      if (overriding) {
        if (!ACTIVE.includes(p.status)) throw gateBlocked(`A ${p.status} project cannot be closed by override.`);
        if (!remarks || remarks.length < 10) throw badRequest('reason_required', 'Say why this project closes without the customer\'s sign-off, and who was consulted.');
        const overrideId = randomUUID();
        await c.query(`UPDATE gw.projects SET status = 'Completed', closure_override_id = $2, actual_end_date = COALESCE(actual_end_date, $3::date),
                         updated_by = $4, updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id, overrideId, dubaiToday(), ctx.userId]);
        await statusHistory(c, ctx, id, p.status, 'Completed', `Closed without sign-off: ${remarks}`);
        await audit(c, ctx, { entityType: 'projects', entityId: id, action: 'override', field: 'status', oldValue: p.status, newValue: 'Completed',
          reason: `override ${overrideId}: ${remarks}` });
        return;
      }
      if (!canMove(p.status, b.status)) {
        const hint = b.status === 'SignedOff' ? ' Record the customer\'s sign-off instead.'
          : b.status === 'Completed' ? ' Record the sign-off first, or ask Siva or Chockas to close it by override.' : '';
        throw gateBlocked(`A project cannot move from ${p.status} to ${b.status}.${hint}`);
      }
      if (b.status === 'Cancelled') {
        require_(ctx, 'projects.approve');
        if (!remarks || remarks.length < 3) throw badRequest('reason_required', 'Say why the project is cancelled.');
      }
      if (['OnHold', 'Delayed'].includes(b.status) && !remarks) throw badRequest('reason_required', `Say why the project is ${b.status === 'OnHold' ? 'on hold' : 'delayed'}.`);
      const start = b.status === 'InProgress' && !p.actual_start_date ? dubaiToday() : null;
      const end = b.status === 'Completed' ? dubaiToday() : null;
      await c.query(`UPDATE gw.projects SET status = $2::gw.project_status, actual_start_date = COALESCE(actual_start_date, $3::date),
                       actual_end_date = COALESCE($4::date, actual_end_date), updated_by = $5, updated_at = now(), row_version = row_version + 1
                      WHERE id = $1`, [id, b.status, start, end, ctx.userId]);
      await statusHistory(c, ctx, id, p.status, b.status, remarks);
    }));
    return { data: { ok: true } };
  });

  /** A new baseline version. The old one stays, so slippage is always visible. */
  app.post('/api/v1/projects/:id/baselines', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ startDate: isoDate, endDate: isoDate, agreedDays: z.number().positive().max(100_000),
      reason: z.string().trim().min(5).max(2000) }).strict(), req.body);
    if (b.endDate < b.startDate) throw badRequest('bad_dates', 'The project must end after it starts.');
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager can re-baseline this project.');
      if (!ACTIVE.includes(p.status)) throw gateBlocked(`A ${p.status} project cannot be re-baselined.`);
      const v = (await c.query(`SELECT COALESCE(max(version_no), 0) + 1 AS v FROM gw.project_baselines WHERE project_id = $1`, [id])).rows[0].v;
      await c.query(`UPDATE gw.project_baselines SET is_current = false WHERE project_id = $1`, [id]);
      await c.query(`INSERT INTO gw.project_baselines (project_id, version_no, estimated_start_date, estimated_end_date, agreed_days, is_current, created_by)
                     VALUES ($1,$2,$3,$4,$5,true,$6)`, [id, v, b.startDate, b.endDate, b.agreedDays, ctx.userId]);
      await audit(c, ctx, { entityType: 'projects', entityId: id, action: 'update', field: 'baseline', newValue: `v${v}`, reason: b.reason });
      await statusHistory(c, ctx, id, p.status, p.status, `Re-baselined to v${v}: ${b.reason}`);
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  app.post('/api/v1/projects/:id/resources', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ employeeId: uuid, roleName: text(120).nullish(), allocatedDays: z.number().min(0).max(10_000).nullish(),
      allocatedFrom: isoDate.nullish(), allocatedTo: isoDate.nullish() }).strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager can change the team.');
      const e = await c.query(`SELECT 1 FROM gw.employees WHERE id = $1 AND is_active`, [b.employeeId]);
      if (!e.rows.length) throw badRequest('unknown_employee', 'That person is not an active employee.');
      const dup = await c.query(`SELECT 1 FROM gw.project_resources WHERE project_id = $1 AND employee_id = $2`, [id, b.employeeId]);
      if (dup.rows.length) throw conflict('duplicate', 'That person is already on the team.');
      await c.query(`INSERT INTO gw.project_resources (project_id, employee_id, role_name, allocated_days, allocated_from, allocated_to)
                     VALUES ($1,$2,$3,$4,$5,$6)`, [id, b.employeeId, b.roleName ?? null, b.allocatedDays ?? null, b.allocatedFrom ?? null, b.allocatedTo ?? null]);
      await audit(c, ctx, { entityType: 'project_resources', entityId: id, action: 'create', newValue: b.employeeId });
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  app.delete('/api/v1/project-resources/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const r = (await c.query(`SELECT * FROM gw.project_resources WHERE id = $1`, [id])).rows[0];
      if (!r) throw notFound('Team member');
      const p = await loadProject(c, ctx, scope, r.project_id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager can change the team.');
      if (r.employee_id === p.project_manager_id) throw gateBlocked('Change the project manager before taking them off the team.');
      await c.query(`DELETE FROM gw.project_resources WHERE id = $1`, [id]);
      await audit(c, ctx, { entityType: 'project_resources', entityId: r.project_id, action: 'update', field: 'removed', oldValue: r.employee_id });
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/projects/:id/milestones', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(milestoneIn.strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager can add milestones.');
      if (b.isBillingMilestone) {
        const sum = Number((await c.query(`SELECT COALESCE(sum(billing_pct), 0) AS s FROM gw.milestones WHERE project_id = $1 AND is_billing_milestone`, [id])).rows[0].s);
        if (sum + (b.billingPct ?? 0) > 100.0001) throw badRequest('billing_over_100', `Billing milestones would reach ${sum + (b.billingPct ?? 0)}%.`);
      }
      const n = (await c.query(`SELECT COALESCE(max(sort_order), 0) + 1 AS n FROM gw.milestones WHERE project_id = $1`, [id])).rows[0].n;
      await c.query(`INSERT INTO gw.milestones (project_id, name, description, due_date, is_billing_milestone, billing_pct, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, b.name, b.description ?? null, b.dueDate ?? null, b.isBillingMilestone, b.isBillingMilestone ? (b.billingPct ?? null) : null, n]);
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  app.patch('/api/v1/milestones/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ name: text().optional(), description: longText.nullish(), dueDate: isoDate.nullish(),
      completed: z.boolean().optional() }).strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const m = (await c.query(`SELECT * FROM gw.milestones WHERE id = $1`, [id])).rows[0];
      if (!m) throw notFound('Milestone');
      const p = await loadProject(c, ctx, scope, m.project_id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager can change milestones.');
      if (m.completed_date && b.completed !== false && (b.name || b.dueDate !== undefined)) throw gateBlocked('A reached milestone cannot be changed. Reopen it first.');
      await c.query(
        `UPDATE gw.milestones SET name = COALESCE($2, name), description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                due_date = CASE WHEN $5::boolean THEN $6::date ELSE due_date END,
                completed_date = CASE WHEN $7::text = 'yes' THEN COALESCE(completed_date, $8::date) WHEN $7::text = 'no' THEN NULL ELSE completed_date END,
                completed_by = CASE WHEN $7::text = 'yes' THEN $9 WHEN $7::text = 'no' THEN NULL ELSE completed_by END
          WHERE id = $1`,
        [id, b.name ?? null, b.description !== undefined, b.description ?? null, b.dueDate !== undefined, b.dueDate ?? null,
         b.completed === undefined ? 'keep' : b.completed ? 'yes' : 'no', dubaiToday(), ctx.userId]);
      if (b.completed !== undefined) {
        await audit(c, ctx, { entityType: 'milestones', entityId: id, action: 'update', field: 'completed_date', newValue: b.completed ? dubaiToday() : null,
          reason: m.is_billing_milestone ? `Billing milestone (${m.billing_pct}%)` : undefined });
      }
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/projects/:id/tasks', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'project_tasks.create');
    const { id } = parse(idParam, req.params);
    const b = parse(taskIn, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, require_(ctx, 'projects.view'), id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager, coordinator or team lead can add tasks.');
      if (!ACTIVE.includes(p.status)) throw gateBlocked(`A ${p.status} project takes no new tasks.`);
      if (b.milestoneId) {
        const m = await c.query(`SELECT 1 FROM gw.milestones WHERE id = $1 AND project_id = $2`, [b.milestoneId, id]);
        if (!m.rows.length) throw badRequest('wrong_project', 'That milestone belongs to another project.');
      }
      const n = (await c.query(`SELECT count(*)::int + 1 AS n FROM gw.project_tasks WHERE project_id = $1`, [id])).rows[0].n;
      await c.query(
        `INSERT INTO gw.project_tasks (task_no, project_id, milestone_id, name, description, assigned_to, sbu_id, start_date, due_date,
            estimated_days, weight, priority, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [`T-${String(n).padStart(3, '0')}`, id, b.milestoneId ?? null, b.name, b.description ?? null, b.assignedTo ?? null, b.sbuId ?? p.sbu_id ?? null,
         b.startDate ?? null, b.dueDate ?? null, b.estimatedDays ?? null, b.weight, b.priority ?? null,
         b.assignedTo ? 'Planned' : 'NotStarted', ctx.userId]);
      if (b.assignedTo) {
        await c.query(`INSERT INTO gw.project_resources (project_id, employee_id, role_name) SELECT $1, $2, 'Engineer'
                        WHERE NOT EXISTS (SELECT 1 FROM gw.project_resources WHERE project_id = $1 AND employee_id = $2)`, [id, b.assignedTo]);
      }
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  /** Assignees update their own task's status and progress; managers change anything. */
  app.patch('/api/v1/project-tasks/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'project_tasks.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(taskPatch, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const t = (await c.query(`SELECT * FROM gw.project_tasks WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!t) throw notFound('Task');
      const p = await loadProject(c, ctx, require_(ctx, 'projects.view'), t.project_id);
      const mgr = isManager(ctx, p) || scope === 'A' || scope === 'S';
      const mine = !!ctx.employeeId && t.assigned_to === ctx.employeeId;
      if (!mgr && !mine) throw forbidden('Only the assignee or the project manager can change this task.');
      const keys = Object.keys(b);
      if (!mgr && keys.some((k) => !['status', 'pctComplete', 'remarks'].includes(k))) {
        throw forbidden('As the assignee you can change the status, progress and remarks. Ask the project manager for the rest.');
      }
      if (!ACTIVE.includes(p.status)) throw gateBlocked(`Tasks on a ${p.status} project are closed.`);
      const map: Record<string, string> = { name: 'name', description: 'description', milestoneId: 'milestone_id', assignedTo: 'assigned_to', sbuId: 'sbu_id',
        startDate: 'start_date', dueDate: 'due_date', estimatedDays: 'estimated_days', weight: 'weight', priority: 'priority', remarks: 'remarks' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      let status = b.status; let pctDone = b.pctComplete;
      if (status === 'Completed') pctDone = 100;
      if (pctDone === 100 && !status) status = 'Completed';
      // Progress on a task nobody had started means it has started.
      if (!status && pctDone !== undefined && pctDone > 0 && ['NotStarted', 'Planned'].includes(t.status)) status = 'InProgress';
      if (status) { params.push(status); sets.push(`status = $${params.length}::gw.task_status`); }
      if (pctDone !== undefined) { params.push(pctDone); sets.push(`pct_complete = $${params.length}`); }
      if (status === 'Completed') { params.push(dubaiToday()); sets.push(`completed_date = COALESCE(completed_date, $${params.length}::date)`); }
      else if (status) sets.push('completed_date = NULL');
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()');
      params.push(id);
      await c.query(`UPDATE gw.project_tasks SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
      if (b.assignedTo) {
        await c.query(`INSERT INTO gw.project_resources (project_id, employee_id, role_name) SELECT $1, $2, 'Engineer'
                        WHERE NOT EXISTS (SELECT 1 FROM gw.project_resources WHERE project_id = $1 AND employee_id = $2)`, [t.project_id, b.assignedTo]);
      }
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/projects/:id/updates', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ ragStatus: z.enum(RAG), summary: z.string().trim().min(5).max(5000), nextSteps: longText.nullish(),
      risks: longText.nullish() }).strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, scope, id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager, coordinator or team lead posts project updates.');
      await c.query(`INSERT INTO gw.project_updates (project_id, rag_status, summary, next_steps, risks, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, b.ragStatus, b.summary, b.nextSteps ?? null, b.risks ?? null, ctx.userId]);
      await c.query(`UPDATE gw.projects SET rag_status = $2, updated_at = now() WHERE id = $1`, [id, b.ragStatus]);
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  /** The customer's sign-off: the gate to closing a project and, for services, to invoicing. */
  app.post('/api/v1/projects/:id/signoff', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'signoff.create');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ signoffDate: isoDate, signedByName: text(), remarks: longText.nullish() }).strict(), req.body);
    if (b.signoffDate > dubaiToday()) throw badRequest('future_date', 'A sign-off cannot be dated in the future.');
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const p = await loadProject(c, ctx, require_(ctx, 'projects.view'), id, true);
      if (scope === 'O' && !isManager(ctx, p)) throw forbidden('Only the project manager records the sign-off.');
      if (!['ReadyForSignoff', 'InProgress', 'Delayed', 'OnHold'].includes(p.status)) throw gateBlocked(`A ${p.status} project cannot be signed off.`);
      if (p.signoff_id) throw gateBlocked('This project already has a sign-off on record.');
      const so = await c.query(`INSERT INTO gw.signoffs (project_id, signoff_date, signed_by_name, recorded_by, remarks) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [id, b.signoffDate, b.signedByName, ctx.userId, b.remarks ?? null]);
      await c.query(`UPDATE gw.projects SET signoff_id = $2, status = 'SignedOff', updated_by = $3, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
        [id, so.rows[0].id, ctx.userId]);
      await statusHistory(c, ctx, id, p.status, 'SignedOff', `Signed off by ${b.signedByName} on ${b.signoffDate}`);
      await audit(c, ctx, { entityType: 'projects', entityId: id, action: 'approve', field: 'signoff', reason: `Signed by ${b.signedByName}` });
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  /* ── timesheets ── */

  /** Your own time. You must be on the project (team, task, or managing it). */
  app.post('/api/v1/timesheets', async (req, reply) => {
    const ctx = req.auth;
    if (!ctx.employeeId) throw forbidden('Your login is not linked to an employee record, so it cannot book time.');
    const b = parse(timeIn, req.body);
    if (b.workDate > dubaiToday()) throw badRequest('future_date', 'Time cannot be booked in the future.');
    const id = await guard(() => tx({ userId: ctx.userId, employeeId: ctx.employeeId }, async (c) => {
      const p = (await c.query(`SELECT * FROM gw.projects WHERE id = $1`, [b.projectId])).rows[0] as Row | undefined;
      if (!p) throw notFound('Project');
      if (['Completed', 'Cancelled'].includes(p.status)) throw gateBlocked(`Time cannot be booked on a ${p.status.toLowerCase()} project.`);
      const onIt = isManager(ctx, p) || (await c.query(
        `SELECT 1 FROM gw.project_resources WHERE project_id = $1 AND employee_id = $2
          UNION ALL SELECT 1 FROM gw.project_tasks WHERE project_id = $1 AND assigned_to = $2 LIMIT 1`, [b.projectId, ctx.employeeId])).rows.length > 0;
      if (!onIt) throw forbidden('You are not on this project. Ask the project manager to add you to the team.');
      if (b.taskId) {
        const t = await c.query(`SELECT 1 FROM gw.project_tasks WHERE id = $1 AND project_id = $2`, [b.taskId, b.projectId]);
        if (!t.rows.length) throw badRequest('wrong_project', 'That task belongs to another project.');
      }
      const day = Number((await c.query(`SELECT COALESCE(sum(hours), 0) AS h FROM gw.timesheet_entries WHERE employee_id = $1 AND work_date = $2
                                           AND withdrawn_at IS NULL AND rejected_at IS NULL`, [ctx.employeeId, b.workDate])).rows[0].h);
      if (day + b.hours > 24) throw badRequest('over_24', `That would make ${day + b.hours} hours on ${b.workDate}.`);
      const r = await c.query(
        `INSERT INTO gw.timesheet_entries (employee_id, project_id, task_id, work_date, hours, is_billable, mode, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [ctx.employeeId, b.projectId, b.taskId ?? null, b.workDate, b.hours, b.isBillable, b.mode ?? null, b.notes ?? null]);
      return r.rows[0].id as string;
    }));
    reply.code(201);
    return { data: { id } };
  });

  app.get('/api/v1/timesheets', async (req) => {
    const ctx = req.auth;
    const f = parse(z.object({ from: isoDate.optional(), to: isoDate.optional(), projectId: uuid.optional(),
      pending: z.enum(['true', 'false']).optional() }), req.query);
    const params: unknown[] = [];
    const where = ['te.withdrawn_at IS NULL', 'te.project_id IS NOT NULL'];
    if (f.pending === 'true') {
      // What the caller can approve: projects they manage, or every project for A/S approvers.
      const ap = scopeFor(ctx, 'projects.approve');
      if (!ap) throw forbidden('You do not approve timesheets.');
      where.push('te.approved_at IS NULL', 'te.rejected_at IS NULL');
      const ps: unknown[] = [];
      let sc = projectScope(ctx, ap, ps, 'p');
      if (ap === 'O') {
        ps.length = 0; ps.push(ctx.employeeId);
        sc = `$1 IN (p.project_manager_id, p.project_coordinator_id, p.team_lead_id)`;
      }
      const shifted = sc.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + params.length}`);
      params.push(...ps);
      where.push(`EXISTS (SELECT 1 FROM gw.projects p WHERE p.id = te.project_id AND ${shifted})`);
      params.push(ctx.employeeId); where.push(`te.employee_id IS DISTINCT FROM $${params.length}`);
    } else {
      params.push(ctx.employeeId); where.push(`te.employee_id = $${params.length}`);
    }
    if (f.from) { params.push(f.from); where.push(`te.work_date >= $${params.length}`); }
    if (f.to) { params.push(f.to); where.push(`te.work_date <= $${params.length}`); }
    if (f.projectId) { params.push(f.projectId); where.push(`te.project_id = $${params.length}`); }
    const rows = await q(
      `SELECT te.id, te.employee_id, e.full_name, te.project_id, p.project_no, p.name AS project_name, te.task_id, t.task_no, t.name AS task_name,
              te.work_date::text AS work_date, te.hours::float8 AS hours, te.is_billable, te.mode, te.notes,
              te.approved_at, te.rejected_at, te.reject_reason
         FROM gw.timesheet_entries te JOIN gw.employees e ON e.id = te.employee_id JOIN gw.projects p ON p.id = te.project_id
         LEFT JOIN gw.project_tasks t ON t.id = te.task_id
        WHERE ${where.join(' AND ')} ORDER BY te.work_date DESC, te.created_at DESC LIMIT 500`, params);
    return { data: rows };
  });

  /** Own entries only, and only until approved. Withdrawing keeps the row, marked. */
  app.patch('/api/v1/timesheets/:id', async (req) => {
    const ctx = req.auth;
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ hours: z.number().positive().max(24).optional(), notes: longText.nullish(), isBillable: z.boolean().optional(),
      taskId: uuid.nullish(), withdraw: z.boolean().optional() }).strict(), req.body);
    await guard(() => tx({ userId: ctx.userId }, async (c) => {
      const te = (await c.query(`SELECT * FROM gw.timesheet_entries WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!te || te.employee_id !== ctx.employeeId) throw notFound('Time entry');
      if (te.approved_at) throw gateBlocked('Approved time cannot be changed. Ask the project manager to correct it.');
      if (te.withdrawn_at) throw gateBlocked('This entry was withdrawn.');
      if (b.withdraw) {
        await c.query(`UPDATE gw.timesheet_entries SET withdrawn_at = now(), updated_at = now() WHERE id = $1`, [id]);
        return;
      }
      await c.query(`UPDATE gw.timesheet_entries SET hours = COALESCE($2, hours), notes = CASE WHEN $3::boolean THEN $4 ELSE notes END,
                       is_billable = COALESCE($5, is_billable), task_id = CASE WHEN $6::boolean THEN $7::uuid ELSE task_id END,
                       rejected_at = NULL, rejected_by = NULL, reject_reason = NULL, updated_at = now() WHERE id = $1`,
        [id, b.hours ?? null, b.notes !== undefined, b.notes ?? null, b.isBillable ?? null, b.taskId !== undefined, b.taskId ?? null]);
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/timesheets/decide', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'projects.approve');
    const b = parse(z.object({ ids: z.array(uuid).min(1).max(500), decision: z.enum(['approve', 'reject']),
      reason: longText.nullish() }).strict(), req.body);
    if (b.decision === 'reject' && (!b.reason || b.reason.trim().length < 3)) throw badRequest('reason_required', 'Say why the time is rejected so it can be corrected.');
    const n = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const rows = (await c.query(`SELECT te.*, p.project_manager_id, p.project_coordinator_id, p.team_lead_id, p.sbu_id
                                     FROM gw.timesheet_entries te JOIN gw.projects p ON p.id = te.project_id
                                    WHERE te.id = ANY($1::uuid[]) FOR UPDATE OF te`, [b.ids])).rows as Row[];
      if (rows.length !== b.ids.length) throw notFound('Time entry');
      for (const r of rows) {
        if (r.employee_id === ctx.employeeId && !ctx.roles.includes('SUPER_ADMIN')) throw forbidden('You cannot approve your own time.');
        const mgr = !!ctx.employeeId && [r.project_manager_id, r.project_coordinator_id, r.team_lead_id].includes(ctx.employeeId);
        if (scope === 'O' && !mgr) throw forbidden('You can approve time only on projects you manage.');
        if (scope === 'S' && !mgr && !ctx.sbuIds.includes(r.sbu_id)) throw forbidden('You can approve time only in your SBU.');
        if (r.approved_at || r.rejected_at || r.withdrawn_at) throw gateBlocked('One of those entries has already been decided or withdrawn. Reload the list.');
      }
      if (b.decision === 'approve') {
        await c.query(`UPDATE gw.timesheet_entries SET approved_by = $2, approved_at = now(), updated_at = now() WHERE id = ANY($1::uuid[])`, [b.ids, ctx.userId]);
      } else {
        await c.query(`UPDATE gw.timesheet_entries SET rejected_by = $2, rejected_at = now(), reject_reason = $3, updated_at = now() WHERE id = ANY($1::uuid[])`,
          [b.ids, ctx.userId, b.reason!.trim()]);
      }
      return rows.length;
    }));
    return { data: { count: n } };
  });
}
