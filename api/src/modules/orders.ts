/**
 * Customer POs and the OPR (order processing request).
 *
 * The flow the team already runs, moved into the system:
 *   1. Sales or procurement records the customer's PO against the quotation
 *      version it answers. Lines are copied from the quotation, then edited
 *      to match what the customer actually ordered.
 *   2. The PO is checked against that quotation: quantities, prices,
 *      currency, lines added or dropped, booked margin against the floors.
 *   3. Submitting it is the OPR. It takes the next GT number (GT26-0085…)
 *      and freezes the check, so the approver's view is on record.
 *   4. Siva approves, or returns it with a reason. Approval wins the enquiry
 *      and puts the order in the Accounts queue: raise the supplier PO,
 *      prepare payment, invoice — in AED or USD as the PO says.
 *
 * Booked cost comes from the quotation line each PO line answers. Nobody
 * types a cost here, so booked margin is provable.
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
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
  ccy, cursorQ, decodeCursor, encodeCursor, guard, idParam, isoDate, likeTerm, limitQ, longText, parse, text, txCtx, uuid,
} from './_service-shared.js';

export const PO_STATUSES = ['Draft', 'Submitted', 'Returned', 'Approved', 'Cancelled', 'Closed'] as const;
const EDITABLE = ['Draft', 'Returned'];

/* ───────────────────────── the check ───────────────────────── */

export type Severity = 'block' | 'hold' | 'info';
export interface Flag { code: string; severity: Severity; message: string; lineId?: string }

export interface CheckLine {
  id: string; line_no: number; description: string; line_type: 'Product' | 'Service';
  quotation_line_id: string | null; quantity: number; unit_price: number; unit_cost: number;
  quoted_quantity: number | null; quoted_unit_price: number | null;
}
export interface CheckInput {
  poCurrency: string; quoteCurrency: string; quoteStatus: string; quoteValidUntil: string | null;
  poDate: string; poReceivedDate: string; today: string;
  quoteTotal: number; lines: CheckLine[]; duplicatePoNumber: boolean;
  hardFloorPct: number | null; holdProductPct: number; holdServicePct: number;
}
export interface CheckResult {
  flags: Flag[];
  totals: {
    poTotal: number; quoteTotal: number; difference: number; cost: number; grossProfit: number; marginPct: number | null;
    productSell: number; productMarginPct: number | null; serviceSell: number; serviceMarginPct: number | null;
  };
  floors: { hardFloorPct: number | null; holdProductPct: number; holdServicePct: number };
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (gp: number, sell: number) => (sell > 0 ? r2((gp / sell) * 100) : null);
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Pure: the same input always gives the same flags. Tested directly. */
export function checkPo(i: CheckInput): CheckResult {
  const flags: Flag[] = [];
  let poTotal = 0, cost = 0, pSell = 0, pCost = 0, sSell = 0, sCost = 0;
  for (const l of i.lines) {
    const sell = l.quantity * l.unit_price;
    const c = l.quantity * l.unit_cost;
    poTotal += sell; cost += c;
    if (l.line_type === 'Service') { sSell += sell; sCost += c; } else { pSell += sell; pCost += c; }
    const label = `Line ${l.line_no} (${l.description.slice(0, 60)})`;
    if (!l.quotation_line_id) {
      flags.push({ code: 'EXTRA_LINE', severity: 'hold', lineId: l.id,
        message: `${label} is not on the quotation, so it has no booked cost. Quote it first, or confirm the cost with procurement.` });
      continue;
    }
    if (l.quoted_quantity != null && l.quantity === 0 && l.quoted_quantity > 0) {
      flags.push({ code: 'NOT_ORDERED', severity: 'info', lineId: l.id, message: `${label} was quoted but not ordered.` });
    } else if (l.quoted_quantity != null && l.quantity > l.quoted_quantity) {
      flags.push({ code: 'QTY_ABOVE_QUOTE', severity: 'hold', lineId: l.id,
        message: `${label}: ordered ${l.quantity}, quoted ${l.quoted_quantity}. Check the supplier price still holds for the larger quantity.` });
    } else if (l.quoted_quantity != null && l.quantity < l.quoted_quantity) {
      flags.push({ code: 'QTY_BELOW_QUOTE', severity: 'info', lineId: l.id,
        message: `${label}: ordered ${l.quantity} of ${l.quoted_quantity} quoted.` });
    }
    if (l.quoted_unit_price != null && l.quantity > 0) {
      if (l.unit_price < l.quoted_unit_price - 0.005) {
        flags.push({ code: 'PRICE_BELOW_QUOTE', severity: 'hold', lineId: l.id,
          message: `${label}: PO price ${fmt(l.unit_price)} is below the quoted ${fmt(l.quoted_unit_price)}.` });
      } else if (l.unit_price > l.quoted_unit_price + 0.005) {
        flags.push({ code: 'PRICE_ABOVE_QUOTE', severity: 'info', lineId: l.id,
          message: `${label}: PO price ${fmt(l.unit_price)} is above the quoted ${fmt(l.quoted_unit_price)}. Confirm with the customer before invoicing.` });
      }
    }
  }
  if (i.poCurrency !== i.quoteCurrency) {
    flags.push({ code: 'CURRENCY_MISMATCH', severity: 'hold', message: `The PO is in ${i.poCurrency} but the quotation is in ${i.quoteCurrency}.` });
  }
  if (!['Approved', 'Submitted'].includes(i.quoteStatus)) {
    flags.push({ code: 'QUOTE_NOT_APPROVED', severity: 'hold', message: `The quotation version is ${i.quoteStatus}, not approved or submitted.` });
  }
  if (i.quoteValidUntil && i.quoteValidUntil < i.poDate) {
    flags.push({ code: 'QUOTE_EXPIRED', severity: 'info', message: `The quotation was valid until ${i.quoteValidUntil}; the PO is dated ${i.poDate}. Supplier prices may have moved.` });
  }
  if (i.poDate > i.today) flags.push({ code: 'PO_DATE_FUTURE', severity: 'hold', message: `The PO date ${i.poDate} is in the future.` });
  if (i.poReceivedDate < i.poDate) flags.push({ code: 'RECEIVED_BEFORE_DATED', severity: 'info', message: 'The PO was received before the date printed on it.' });
  if (i.duplicatePoNumber) {
    flags.push({ code: 'DUPLICATE_PO_NUMBER', severity: 'hold', message: 'This customer PO number is already recorded on another live order for the same customer.' });
  }
  if (i.lines.every((l) => l.quantity === 0)) flags.push({ code: 'EMPTY', severity: 'block', message: 'Nothing is ordered: every line is zero.' });

  const gp = poTotal - cost;
  const marginPct = pct(gp, poTotal);
  const productMarginPct = pct(pSell - pCost, pSell);
  const serviceMarginPct = pct(sSell - sCost, sSell);
  if (i.hardFloorPct != null && marginPct != null && marginPct < i.hardFloorPct) {
    flags.push({ code: 'MARGIN_BELOW_FLOOR', severity: 'block',
      message: `Booked margin ${marginPct}% is below the ${i.hardFloorPct}% floor. Only a Super Administrator can approve it.` });
  }
  if (productMarginPct != null && pSell > 0 && productMarginPct < i.holdProductPct) {
    flags.push({ code: 'PRODUCT_MARGIN_LOW', severity: 'hold', message: `Product margin ${productMarginPct}% is under the ${i.holdProductPct}% hold line.` });
  }
  if (serviceMarginPct != null && sSell > 0 && serviceMarginPct < i.holdServicePct) {
    flags.push({ code: 'SERVICE_MARGIN_LOW', severity: 'hold', message: `Service margin ${serviceMarginPct}% is under the ${i.holdServicePct}% hold line.` });
  }
  const difference = r2(poTotal - i.quoteTotal);
  if (Math.abs(difference) >= 0.01) {
    flags.push({ code: 'TOTAL_DIFFERS', severity: 'info', message: `The PO total differs from the quotation by ${fmt(difference)} ${i.poCurrency}.` });
  }
  const order: Record<Severity, number> = { block: 0, hold: 1, info: 2 };
  flags.sort((a, b) => order[a.severity] - order[b.severity]);
  return {
    flags,
    totals: { poTotal: r2(poTotal), quoteTotal: r2(i.quoteTotal), difference, cost: r2(cost), grossProfit: r2(gp), marginPct,
      productSell: r2(pSell), productMarginPct, serviceSell: r2(sSell), serviceMarginPct },
    floors: { hardFloorPct: i.hardFloorPct, holdProductPct: i.holdProductPct, holdServicePct: i.holdServicePct },
  };
}

/* ───────────────────────── helpers ───────────────────────── */

const dubaiToday = () => new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);

async function companyIdFor(c: pg.PoolClient): Promise<string> {
  const r = await c.query(`SELECT id FROM gw.companies WHERE code = $1 AND is_active`, [config.companyCode]);
  if (!r.rows.length) throw badRequest('no_company', `Company ${config.companyCode} is not set up.`);
  return r.rows[0].id as string;
}

/**
 * Who sees which orders. Sales: their own accounts. SBU staff: orders with a
 * line in their SBU. A PM: orders behind the projects they run.
 */
export function poScope(ctx: AuthCtx, scope: Scope, params: unknown[], a = 'po'): string {
  if (scope === 'A' || scope === 'D') return 'TRUE';
  const parts: string[] = [];
  params.push(ctx.userId); const u = `$${params.length}`;
  parts.push(`${a}.created_by = ${u}`);
  if (ctx.employeeId) {
    params.push(ctx.employeeId); const e = `$${params.length}`;
    parts.push(`${a}.account_manager_id = ${e}`);
    parts.push(`EXISTS (SELECT 1 FROM gw.projects pj WHERE pj.customer_po_id = ${a}.id AND ${e} IN (pj.project_manager_id, pj.project_coordinator_id, pj.team_lead_id))`);
  }
  if ((scope === 'S' || scope === 'T') && ctx.sbuIds.length) {
    params.push(ctx.sbuIds); const s = `$${params.length}::uuid[]`;
    parts.push(`EXISTS (SELECT 1 FROM gw.customer_po_lines pl WHERE pl.customer_po_id = ${a}.id AND pl.sbu_id = ANY(${s}))`);
    parts.push(`EXISTS (SELECT 1 FROM gw.enquiries eq WHERE eq.id = ${a}.enquiry_id AND eq.primary_sbu_id = ANY(${s}))`);
  }
  return `(${parts.join(' OR ')})`;
}

const PO_COLS = `po.id, po.po_ref, po.gt_number, po.customer_po_number, po.status, po.customer_id, cu.name AS customer_name,
  cu.customer_code, po.end_customer_name, po.enquiry_id, e.enquiry_no, e.title AS enquiry_title, e.stage AS enquiry_stage,
  po.quotation_version_id, qt.quotation_no, qv.version_no AS quotation_version_no, qv.status AS quotation_status,
  po.account_manager_id, am.full_name AS account_manager_name, po.po_date::text AS po_date,
  po.po_received_date::text AS po_received_date, po.expected_delivery::text AS expected_delivery, po.currency,
  po.po_amount, po.tax_amount, po.net_value, po.payment_terms_days, po.delivery_terms, po.notes,
  po.booked_cost, po.booked_gross_profit, po.booked_margin_pct,
  po.submitted_at, sb.display_name AS submitted_by_name, po.decided_at, db.display_name AS decided_by_name, po.decision_remarks,
  po.accounts_actioned_at, ab.display_name AS accounts_actioned_by_name, po.accounts_note,
  po.created_at, cb.display_name AS created_by_name, po.created_by, po.row_version,
  COALESCE(jsonb_array_length(po.check_result->'flags'), 0) AS flag_count,
  (SELECT count(*)::int FROM jsonb_array_elements(COALESCE(po.check_result->'flags','[]'::jsonb)) f WHERE f->>'severity' = 'block') AS block_count,
  (SELECT count(*)::int FROM jsonb_array_elements(COALESCE(po.check_result->'flags','[]'::jsonb)) f WHERE f->>'severity' = 'hold') AS hold_count,
  (SELECT count(*)::int FROM gw.projects pj WHERE pj.customer_po_id = po.id) AS project_count`;
const PO_FROM = `FROM gw.customer_pos po
  JOIN gw.customers cu ON cu.id = po.customer_id
  JOIN gw.enquiries e ON e.id = po.enquiry_id
  JOIN gw.quotation_versions qv ON qv.id = po.quotation_version_id
  JOIN gw.quotations qt ON qt.id = qv.quotation_id
  LEFT JOIN gw.employees am ON am.id = po.account_manager_id
  LEFT JOIN gw.users sb ON sb.id = po.submitted_by
  LEFT JOIN gw.users db ON db.id = po.decided_by
  LEFT JOIN gw.users ab ON ab.id = po.accounts_actioned_by
  LEFT JOIN gw.users cb ON cb.id = po.created_by`;

const isOwnPo = (ctx: AuthCtx, r: Row) => r.created_by === ctx.userId || (!!ctx.employeeId && r.account_manager_id === ctx.employeeId);

async function loadPo(c: pg.PoolClient, ctx: AuthCtx, scope: Scope, id: string, lock = false): Promise<Row> {
  const params: unknown[] = [id];
  const sc = poScope(ctx, scope, params);
  const r = await c.query(`SELECT po.* FROM gw.customer_pos po WHERE po.id = $1 AND ${sc} ${lock ? 'FOR UPDATE OF po' : ''}`, params);
  if (!r.rows.length) throw notFound('Order');
  return r.rows[0] as Row;
}

async function history(c: pg.PoolClient, ctx: AuthCtx, poId: string, from: string | null, to: string, remarks?: string | null) {
  await c.query(`INSERT INTO gw.customer_po_history (customer_po_id, from_status, to_status, remarks, changed_by) VALUES ($1,$2,$3,$4,$5)`,
    [poId, from, to, remarks ?? null, ctx.userId]);
}

/** Recompute totals and booked figures from the lines. Called after every line change. */
async function recompute(c: pg.PoolClient, poId: string) {
  await c.query(
    `UPDATE gw.customer_pos po SET
        po_amount = t.sell, net_value = t.sell + po.tax_amount, booked_cost = t.cost,
        booked_gross_profit = t.sell - t.cost,
        booked_margin_pct = CASE WHEN t.sell > 0 THEN round(((t.sell - t.cost) / t.sell * 100)::numeric, 4) END,
        updated_at = now()
       FROM (SELECT COALESCE(sum(quantity * unit_price), 0) AS sell, COALESCE(sum(quantity * unit_cost), 0) AS cost
               FROM gw.customer_po_lines WHERE customer_po_id = $1) t
      WHERE po.id = $1`, [poId]);
  await c.query(`UPDATE gw.customer_po_lines SET line_total = quantity * unit_price WHERE customer_po_id = $1`, [poId]);
}

async function holdLines(c: pg.PoolClient | null): Promise<{ product: number; service: number }> {
  const sql = `SELECT value FROM gw.settings WHERE key = 'opr.hold_margin_pct'`;
  const row = c ? (await c.query(sql)).rows[0] : await q1(sql);
  const v = (row?.value ?? {}) as { product?: number; service?: number };
  // Siva's hold lines (Dec 2026): 5% on hardware, 40% on service and support.
  return { product: Number(v.product ?? 5), service: Number(v.service ?? 40) };
}

/** Build the check for one PO from the database. */
async function runCheck(c: pg.PoolClient, poId: string): Promise<CheckResult> {
  const po = (await c.query(
    `SELECT po.*, qv.currency AS quote_currency, qv.status AS quote_status, qv.valid_until::text AS quote_valid_until,
            qv.total_sell AS quote_total, e.business_type_id
       FROM gw.customer_pos po JOIN gw.quotation_versions qv ON qv.id = po.quotation_version_id
       JOIN gw.enquiries e ON e.id = po.enquiry_id WHERE po.id = $1`, [poId])).rows[0] as Row;
  const lines = (await c.query(
    `SELECT id, line_no, description, line_type, quotation_line_id, quantity::float8 AS quantity, unit_price::float8 AS unit_price,
            unit_cost::float8 AS unit_cost, quoted_quantity::float8 AS quoted_quantity, quoted_unit_price::float8 AS quoted_unit_price
       FROM gw.customer_po_lines WHERE customer_po_id = $1 ORDER BY line_no`, [poId])).rows as CheckLine[];
  const dup = await c.query(
    `SELECT 1 FROM gw.customer_pos WHERE customer_id = $1 AND lower(customer_po_number) = lower($2) AND id <> $3
        AND status <> 'Cancelled' LIMIT 1`, [po.customer_id, po.customer_po_number, poId]);
  const floor = await c.query(
    `SELECT min_margin_pct::float8 AS m FROM gw.margin_rules
      WHERE business_type_id = $1 AND effective_from <= current_date AND (effective_to IS NULL OR effective_to > current_date)
      ORDER BY effective_from DESC LIMIT 1`, [po.business_type_id]);
  const hold = await holdLines(c);
  return checkPo({
    poCurrency: String(po.currency).trim(), quoteCurrency: String(po.quote_currency).trim(), quoteStatus: po.quote_status,
    quoteValidUntil: po.quote_valid_until, poDate: iso(po.po_date), poReceivedDate: iso(po.po_received_date), today: dubaiToday(),
    quoteTotal: Number(po.quote_total), lines, duplicatePoNumber: dup.rows.length > 0,
    hardFloorPct: floor.rows[0]?.m ?? null, holdProductPct: hold.product, holdServicePct: hold.service,
  });
}
const iso = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

/** The check result with money hidden from people who may not see cost or margin. */
function maskCheck(ctx: AuthCtx, r: CheckResult, own: boolean): Partial<CheckResult> {
  const seesCost = ctx.fields.has('supplier_cost');
  const seesMargin = ctx.fields.has('margin') || (own && ctx.fieldsOwnOnly.has('margin'));
  const t: Record<string, unknown> = { ...r.totals };
  if (!seesCost) delete t.cost;
  if (!seesMargin) for (const k of ['grossProfit', 'marginPct', 'productMarginPct', 'serviceMarginPct']) delete t[k];
  // Flags name margin percentages; people without margin rights see that a margin flag exists, not the number.
  const flags = r.flags.map((f) => (!seesMargin && /MARGIN/.test(f.code)
    ? { ...f, message: f.severity === 'block' ? 'Booked margin is below the hard floor.' : 'Booked margin is under the hold line.' } : f));
  return { flags, totals: t as CheckResult['totals'], floors: r.floors };
}

/** Next GT number for the year: continues the highest one already used. */
async function nextGtNumber(c: pg.PoolClient): Promise<string> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtext('gw.gt_number'))`);
  const yy = dubaiToday().slice(2, 4);
  const r = await c.query(
    `SELECT max(substring(gt_number from 6)::int) AS n FROM gw.customer_pos WHERE gt_number LIKE $1`, [`GT${yy}-%`]);
  const n = Number(r.rows[0]?.n ?? 0) + 1;
  return `GT${yy}-${String(n).padStart(4, '0')}`;
}

/* ───────────────────────── schemas ───────────────────────── */

const createBody = z.object({
  quotationVersionId: uuid,
  customerPoNumber: text(120),
  poDate: isoDate,
  poReceivedDate: isoDate.optional(),
  currency: ccy.optional(),
  taxAmount: z.number().nonnegative().max(1e14).optional(),
  paymentTermsDays: z.number().int().min(0).max(365).optional(),
  deliveryTerms: longText.nullish(),
  expectedDelivery: isoDate.nullish(),
  endCustomerName: text().nullish(),
  notes: longText.nullish(),
  sowScope: longText.optional(),
}).strict();
const patchBody = z.object({
  customerPoNumber: text(120).optional(),
  poDate: isoDate.optional(),
  poReceivedDate: isoDate.optional(),
  currency: ccy.optional(),
  taxAmount: z.number().nonnegative().max(1e14).optional(),
  paymentTermsDays: z.number().int().min(0).max(365).optional(),
  deliveryTerms: longText.nullish(),
  expectedDelivery: isoDate.nullish(),
  endCustomerName: text().nullish(),
  notes: longText.nullish(),
  rowVersion: z.number().int().positive(),
}).strict();
const lineBody = z.object({
  quantity: z.number().min(0).max(1e9).optional(),
  unitPrice: z.number().min(0).max(1e12).optional(),
  description: text(2000).optional(),
  lineType: z.enum(['Product', 'Service']).optional(),
}).strict();
const extraLineBody = z.object({
  description: text(2000), partNumber: text(120).nullish(), quantity: z.number().positive().max(1e9),
  unitPrice: z.number().min(0).max(1e12), lineType: z.enum(['Product', 'Service']).default('Product'), sbuId: uuid.nullish(),
}).strict();
const listQuery = z.object({
  view: z.enum(['mine', 'awaiting', 'accounts', 'all']).default('all'),
  status: z.enum(PO_STATUSES).optional(),
  customerId: uuid.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: limitQ, cursor: cursorQ,
});

/* ───────────────────────── routes ───────────────────────── */

export async function orderRoutes(app: FastifyInstance) {
  /** Quotations that can take a PO: approved or submitted, on an open enquiry the caller may work. */
  app.get('/api/v1/orders/quotable', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.create');
    const f = parse(z.object({ q: z.string().trim().max(100).optional() }), req.query);
    const params: unknown[] = [];
    const where = [`qv.status IN ('Approved','Submitted')`, `e.stage NOT IN ('Lost','Cancelled','Dropped')`,
      `qv.superseded_by IS NULL`];
    if (scope === 'O' && ctx.employeeId) { params.push(ctx.employeeId); where.push(`e.account_manager_id = $${params.length}`); }
    else if (scope !== 'A' && scope !== 'D') where.push('FALSE');
    if (f.q) { params.push(likeTerm(f.q)); where.push(`(e.enquiry_no ILIKE $${params.length} OR e.title ILIKE $${params.length} OR cu.name ILIKE $${params.length} OR qt.quotation_no ILIKE $${params.length})`); }
    const rows = await q(
      `SELECT qv.id AS quotation_version_id, qt.quotation_no, qv.version_no, qv.status, qv.currency, qv.total_sell,
              qv.valid_until::text AS valid_until, qv.payment_terms, e.id AS enquiry_id, e.enquiry_no, e.title, e.stage,
              cu.id AS customer_id, cu.name AS customer_name,
              (SELECT count(*)::int FROM gw.customer_pos p WHERE p.quotation_version_id = qv.id AND p.status <> 'Cancelled') AS po_count
         FROM gw.quotation_versions qv JOIN gw.quotations qt ON qt.id = qv.quotation_id
         JOIN gw.enquiries e ON e.id = qt.enquiry_id JOIN gw.customers cu ON cu.id = e.customer_id
        WHERE ${where.join(' AND ')} ORDER BY qv.created_at DESC LIMIT 50`, params);
    return { data: rows };
  });

  app.get('/api/v1/orders/summary', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.view');
    const params: unknown[] = [];
    const sc = poScope(ctx, scope, params);
    const r = await q1(
      `SELECT count(*) FILTER (WHERE status IN ('Draft','Returned'))::int AS drafts,
              count(*) FILTER (WHERE status = 'Submitted')::int AS awaiting,
              count(*) FILTER (WHERE status = 'Approved' AND accounts_actioned_at IS NULL)::int AS accounts_pending,
              count(*) FILTER (WHERE status = 'Approved' AND decided_at >= date_trunc('month', now()))::int AS approved_this_month,
              COALESCE(sum(net_value) FILTER (WHERE status = 'Approved' AND decided_at >= date_trunc('month', now()) AND currency = 'AED'), 0) AS approved_aed_this_month
         FROM gw.customer_pos po WHERE ${sc}`, params);
    return { data: r };
  });

  app.get('/api/v1/orders', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.view');
    const f = parse(listQuery, req.query);
    const params: unknown[] = [];
    const where = [poScope(ctx, scope, params)];
    if (f.view === 'mine') {
      params.push(ctx.userId); const u = `$${params.length}`;
      params.push(ctx.employeeId); const e = `$${params.length}`;
      where.push(`(po.created_by = ${u} OR po.account_manager_id = ${e})`);
    }
    if (f.view === 'awaiting') where.push(`po.status = 'Submitted'`);
    if (f.view === 'accounts') where.push(`po.status = 'Approved' AND po.accounts_actioned_at IS NULL`);
    if (f.status) { params.push(f.status); where.push(`po.status = $${params.length}`); }
    if (f.customerId) { params.push(f.customerId); where.push(`po.customer_id = $${params.length}`); }
    if (f.q) {
      params.push(likeTerm(f.q));
      where.push(`(po.po_ref ILIKE $${params.length} OR po.gt_number ILIKE $${params.length} OR po.customer_po_number ILIKE $${params.length}
                   OR cu.name ILIKE $${params.length} OR e.enquiry_no ILIKE $${params.length})`);
    }
    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const rows = await q(`SELECT ${PO_COLS} ${PO_FROM} WHERE ${where.join(' AND ')}
      ORDER BY CASE po.status WHEN 'Submitted' THEN 0 WHEN 'Returned' THEN 1 WHEN 'Draft' THEN 2 ELSE 3 END, po.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    return { data: rows.slice(0, f.limit).map((r) => mask(ctx, 'customer_pos', r, isOwnPo(ctx, r))), nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  app.get('/api/v1/orders/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.view');
    const { id } = parse(idParam, req.params);
    const params: unknown[] = [id];
    const sc = poScope(ctx, scope, params);
    const row = await q1(`SELECT ${PO_COLS} ${PO_FROM} WHERE po.id = $1 AND ${sc}`, params);
    if (!row) throw notFound('Order');
    const own = isOwnPo(ctx, row);
    const [lines, hist, sow, projects, frozen] = await Promise.all([
      q(`SELECT l.id, l.line_no, l.description, l.part_number, l.line_type, l.quotation_line_id, l.quantity::float8 AS quantity,
                l.unit_price::float8 AS unit_price, l.line_total::float8 AS line_total, l.quoted_quantity::float8 AS quoted_quantity,
                l.quoted_unit_price::float8 AS quoted_unit_price, l.unit_cost::float8 AS unit_cost,
                (l.quantity * l.unit_cost)::float8 AS line_cost, (l.quantity * (l.unit_price - l.unit_cost))::float8 AS line_gp,
                CASE WHEN l.unit_price > 0 THEN round(((l.unit_price - l.unit_cost) / l.unit_price * 100)::numeric, 2)::float8 END AS line_margin_pct,
                l.sbu_id, s.code AS sbu_code
           FROM gw.customer_po_lines l LEFT JOIN gw.sbus s ON s.id = l.sbu_id WHERE l.customer_po_id = $1 ORDER BY l.line_no`, [id]),
      q(`SELECT h.id, h.from_status, h.to_status, h.remarks, h.changed_at, u.display_name AS changed_by_name
           FROM gw.customer_po_history h LEFT JOIN gw.users u ON u.id = h.changed_by WHERE h.customer_po_id = $1 ORDER BY h.changed_at`, [id]),
      q1(`SELECT s.id, s.version_no, s.scope, s.deliverables, s.exclusions, s.assumptions, s.acceptance_criteria, s.duration_days
            FROM gw.sow_versions s WHERE s.customer_po_id = $1 ORDER BY s.version_no DESC LIMIT 1`, [id]),
      scopeFor(ctx, 'projects.view')
        ? q(`SELECT p.id, p.project_no, p.name, p.status, pm.full_name AS project_manager_name
               FROM gw.projects p LEFT JOIN gw.employees pm ON pm.id = p.project_manager_id WHERE p.customer_po_id = $1 ORDER BY p.created_at`, [id])
        : Promise.resolve(null),
      q1<{ check_result: CheckResult | null }>(`SELECT check_result FROM gw.customer_pos WHERE id = $1`, [id]),
    ]);
    // Live check while it can still change; the frozen one once it is with the approver or beyond.
    const live = EDITABLE.includes(row.status) || !frozen?.check_result
      ? await tx(txCtx(ctx, scope), (c) => runCheck(c, id))
      : frozen.check_result;
    return { data: {
      ...mask(ctx, 'customer_pos', row, own),
      lines: lines.map((l) => mask(ctx, 'customer_po_lines', l, own)),
      check: maskCheck(ctx, live, own),
      checkIsFrozen: !EDITABLE.includes(row.status) && !!frozen?.check_result,
      history: hist, sow, projects,
      can: {
        edit: EDITABLE.includes(row.status) && !!scopeFor(ctx, 'customer_pos.edit'),
        approve: row.status === 'Submitted' && !!scopeFor(ctx, 'customer_pos.approve'),
        accounts: row.status === 'Approved' && !row.accounts_actioned_at && !!(scopeFor(ctx, 'customer_invoices.create') || scopeFor(ctx, 'supplier_pos.create')),
        createProject: row.status === 'Approved' && !!scopeFor(ctx, 'projects.create'),
      },
    } };
  });

  /** Record a PO: copy every line of the quotation version, plus SOW v1 from its scope text. */
  app.post('/api/v1/orders', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.create');
    const b = parse(createBody, req.body);
    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const qv = (await c.query(
        `SELECT qv.*, qt.enquiry_id, e.customer_id, e.account_manager_id, e.stage, e.primary_sbu_id
           FROM gw.quotation_versions qv JOIN gw.quotations qt ON qt.id = qv.quotation_id
           JOIN gw.enquiries e ON e.id = qt.enquiry_id WHERE qv.id = $1`, [b.quotationVersionId])).rows[0] as Row | undefined;
      if (!qv) throw notFound('Quotation version');
      if (scope === 'O' && qv.account_manager_id !== ctx.employeeId) throw forbidden('You can record POs only for your own enquiries.');
      if (!['Approved', 'Submitted'].includes(qv.status)) {
        throw gateBlocked(`That quotation version is ${qv.status}. A PO answers an approved or submitted quotation.`);
      }
      if (['Lost', 'Cancelled', 'Dropped'].includes(qv.stage)) throw gateBlocked(`The enquiry is ${qv.stage}. Reopen it before recording a PO.`);
      const companyId = await companyIdFor(c);
      const poRef = await nextNumber(c, 'customer_po', companyId, 'CPO', 5);
      const terms = b.paymentTermsDays ?? (Number(String(qv.payment_terms ?? '').match(/(\d{1,3})\s*days?/i)?.[1] ?? 30));
      const ins = await c.query(
        `INSERT INTO gw.customer_pos (po_ref, customer_po_number, company_id, customer_id, end_customer_name, enquiry_id,
            quotation_version_id, account_manager_id, po_date, po_received_date, currency, po_amount, tax_amount, net_value,
            payment_terms_days, delivery_terms, expected_delivery, notes, created_by, updated_by, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,0,$13,$14,$15,$16,$17,$17,'Draft') RETURNING id`,
        [poRef, b.customerPoNumber, companyId, qv.customer_id, b.endCustomerName ?? null, qv.enquiry_id, qv.id, qv.account_manager_id,
         b.poDate, b.poReceivedDate ?? dubaiToday(), b.currency ?? String(qv.currency).trim(), b.taxAmount ?? 0, terms,
         b.deliveryTerms ?? qv.delivery_terms ?? null, b.expectedDelivery ?? null, b.notes ?? null, ctx.userId]);
      const poId = ins.rows[0].id as string;
      await c.query(
        `INSERT INTO gw.customer_po_lines (customer_po_id, quotation_line_id, line_no, description, part_number, quantity, unit_price,
            line_total, quoted_quantity, quoted_unit_price, unit_cost, line_type, sbu_id, tax_code_id)
         SELECT $1, ql.id, ql.line_no, ql.description, ql.part_number, ql.quantity, ql.unit_price * (1 - ql.discount_pct / 100),
                ql.line_sell, ql.quantity, ql.unit_price * (1 - ql.discount_pct / 100), ql.unit_cost,
                CASE WHEN ql.service_id IS NOT NULL OR ql.technical_estimate_id IS NOT NULL THEN 'Service' ELSE 'Product' END,
                COALESCE(el.sbu_id, $3), ql.tax_code_id
           FROM gw.quotation_lines ql LEFT JOIN gw.enquiry_lines el ON el.id = ql.enquiry_line_id
          WHERE ql.quotation_version_id = $2 ORDER BY ql.line_no`, [poId, qv.id, qv.primary_sbu_id ?? null]);
      await c.query(
        `INSERT INTO gw.sow_versions (customer_po_id, version_no, scope, deliverables, exclusions, assumptions, created_by)
         VALUES ($1, 1, $2, NULL, $3, $4, $5)`,
        [poId, b.sowScope ?? qv.scope ?? 'As per quotation.', qv.exclusions ?? null, qv.assumptions ?? null, ctx.userId]);
      await c.query(`UPDATE gw.customer_pos SET sow_version_id = (SELECT id FROM gw.sow_versions WHERE customer_po_id = $1 AND version_no = 1) WHERE id = $1`, [poId]);
      await recompute(c, poId);
      await history(c, ctx, poId, null, 'Draft', `Recorded against ${qv.version_no ? `v${qv.version_no}` : 'the quotation'}`);
      await audit(c, ctx, { entityType: 'customer_pos', entityId: poId, action: 'create' });
      return poId;
    }));
    reply.code(201);
    const row = (await q1(`SELECT ${PO_COLS} ${PO_FROM} WHERE po.id = $1`, [id]))!;
    return { data: mask(ctx, 'customer_pos', row, true) };
  });

  app.patch('/api/v1/orders/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(patchBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (!EDITABLE.includes(cur.status)) throw gateBlocked(`A ${cur.status.toLowerCase()} order cannot be edited. Ask the approver to return it.`);
      if (Number(cur.row_version) !== b.rowVersion) throw conflict('stale', 'Someone else changed this order. Reload it and try again.');
      const map: Record<string, string> = { customerPoNumber: 'customer_po_number', poDate: 'po_date', poReceivedDate: 'po_received_date',
        currency: 'currency', taxAmount: 'tax_amount', paymentTermsDays: 'payment_terms_days', deliveryTerms: 'delivery_terms',
        expectedDelivery: 'expected_delivery', endCustomerName: 'end_customer_name', notes: 'notes' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      params.push(ctx.userId); sets.push(`updated_by = $${params.length}`, 'updated_at = now()', 'row_version = row_version + 1');
      params.push(id);
      await c.query(`UPDATE gw.customer_pos SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
      await recompute(c, id);
    }));
    return { data: { ok: true } };
  });

  app.patch('/api/v1/order-lines/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(lineBody, req.body);
    if (b.quantity === undefined && b.unitPrice === undefined && b.description === undefined && b.lineType === undefined) {
      throw badRequest('nothing_to_change', 'Send quantity, unitPrice, description or lineType.');
    }
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const line = (await c.query(`SELECT customer_po_id FROM gw.customer_po_lines WHERE id = $1`, [id])).rows[0];
      if (!line) throw notFound('Order line');
      const cur = await loadPo(c, ctx, scope, line.customer_po_id, true);
      if (!EDITABLE.includes(cur.status)) throw gateBlocked(`A ${cur.status.toLowerCase()} order cannot be edited.`);
      await c.query(
        `UPDATE gw.customer_po_lines SET quantity = COALESCE($2, quantity), unit_price = COALESCE($3, unit_price),
                description = COALESCE($4, description), line_type = COALESCE($5, line_type) WHERE id = $1`,
        [id, b.quantity ?? null, b.unitPrice ?? null, b.description ?? null, b.lineType ?? null]);
      await c.query(`UPDATE gw.customer_pos SET row_version = row_version + 1, updated_by = $2 WHERE id = $1`, [cur.id, ctx.userId]);
      await recompute(c, cur.id);
    }));
    return { data: { ok: true } };
  });

  /** A line the customer ordered that was never quoted. Allowed, but flagged: it has no booked cost. */
  app.post('/api/v1/orders/:id/lines', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(extraLineBody, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (!EDITABLE.includes(cur.status)) throw gateBlocked(`A ${cur.status.toLowerCase()} order cannot be edited.`);
      const n = (await c.query(`SELECT COALESCE(max(line_no), 0) + 1 AS n FROM gw.customer_po_lines WHERE customer_po_id = $1`, [id])).rows[0].n;
      await c.query(
        `INSERT INTO gw.customer_po_lines (customer_po_id, line_no, description, part_number, quantity, unit_price, line_total, line_type, sbu_id)
         VALUES ($1,$2,$3,$4,$5,$6,$5*$6,$7,$8)`, [id, n, b.description, b.partNumber ?? null, b.quantity, b.unitPrice, b.lineType, b.sbuId ?? null]);
      await c.query(`UPDATE gw.customer_pos SET row_version = row_version + 1, updated_by = $2 WHERE id = $1`, [id, ctx.userId]);
      await recompute(c, id);
    }));
    reply.code(201);
    return { data: { ok: true } };
  });

  /** Submit = raise the OPR. Takes the GT number and freezes the check. */
  app.post('/api/v1/orders/:id/submit', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({
      gtNumber: z.string().trim().regex(/^GT\d{2}-\d{4,5}$/, 'Use the GT26-0085 format').optional(),
      remarks: longText.nullish(),
    }).strict(), req.body ?? {});
    const out = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (!EDITABLE.includes(cur.status)) throw gateBlocked(`This order is already ${cur.status.toLowerCase()}.`);
      const check = await runCheck(c, id);
      if (check.flags.some((f) => f.code === 'EMPTY')) throw gateBlocked('Nothing is ordered. Set the quantities the customer ordered first.');
      let gt = cur.gt_number as string | null;
      if (!gt) {
        if (b.gtNumber) {
          await c.query(`SELECT pg_advisory_xact_lock(hashtext('gw.gt_number'))`);
          const taken = await c.query(`SELECT 1 FROM gw.customer_pos WHERE gt_number = $1`, [b.gtNumber]);
          if (taken.rows.length) throw badRequest('gt_taken', `${b.gtNumber} is already used. Leave it empty to take the next number.`);
          gt = b.gtNumber;
        } else gt = await nextGtNumber(c);
      }
      await c.query(
        `UPDATE gw.customer_pos SET status = 'Submitted', gt_number = $2, check_result = $3::jsonb, submitted_at = now(), submitted_by = $4,
                decided_at = NULL, decided_by = NULL, decision_remarks = NULL, updated_by = $4, updated_at = now(), row_version = row_version + 1
          WHERE id = $1`, [id, gt, JSON.stringify(check), ctx.userId]);
      await history(c, ctx, id, cur.status, 'Submitted', b.remarks ?? `OPR ${gt} raised`);
      await audit(c, ctx, { entityType: 'customer_pos', entityId: id, action: 'update', field: 'status', newValue: 'Submitted', reason: gt });
      return { gtNumber: gt, flags: check.flags.length };
    }));
    return { data: out };
  });

  /** The OPR decision. */
  app.post('/api/v1/orders/:id/decide', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.approve');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ decision: z.enum(['approve', 'return']), remarks: longText.nullish() }).strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (cur.status !== 'Submitted') throw gateBlocked(`Only a submitted OPR can be decided; this one is ${cur.status.toLowerCase()}.`);
      const isSuper = ctx.roles.includes('SUPER_ADMIN');
      if (cur.submitted_by === ctx.userId && !isSuper) throw forbidden('You raised this OPR, so someone else must decide it.');
      const remarks = b.remarks?.trim() || null;
      if (b.decision === 'return') {
        if (!remarks || remarks.length < 3) throw badRequest('reason_required', 'Say what needs correcting so the person can fix it.');
        await c.query(`UPDATE gw.customer_pos SET status = 'Returned', decided_at = now(), decided_by = $2, decision_remarks = $3,
                         updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id, ctx.userId, remarks]);
        await history(c, ctx, id, 'Submitted', 'Returned', remarks);
        await audit(c, ctx, { entityType: 'customer_pos', entityId: id, action: 'reject', reason: remarks });
        return;
      }
      const flags = ((cur.check_result as CheckResult | null)?.flags ?? []);
      if (flags.some((f) => f.severity === 'block') && !isSuper) {
        throw forbidden('This OPR has a blocking flag (below the margin floor). Only a Super Administrator can approve it.');
      }
      if (flags.some((f) => f.severity !== 'info') && (!remarks || remarks.length < 3)) {
        throw badRequest('reason_required', 'This OPR has flags on hold. Say why it is approved anyway.');
      }
      await c.query(`UPDATE gw.customer_pos SET status = 'Approved', decided_at = now(), decided_by = $2, decision_remarks = $3,
                       updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id, ctx.userId, remarks]);
      await history(c, ctx, id, 'Submitted', 'Approved', remarks);
      await audit(c, ctx, { entityType: 'customer_pos', entityId: id, action: 'approve', reason: `OPR ${cur.gt_number}${remarks ? `: ${remarks}` : ''}` });
      // An approved OPR wins the enquiry.
      const e = (await c.query(`SELECT stage FROM gw.enquiries WHERE id = $1 FOR UPDATE`, [cur.enquiry_id])).rows[0];
      if (e && e.stage !== 'Won') {
        await c.query(`SET LOCAL search_path TO gw, public`);
        await c.query(`UPDATE gw.enquiries SET stage = 'Won', updated_by = $2, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
          [cur.enquiry_id, ctx.userId]);
        await audit(c, ctx, { entityType: 'enquiries', entityId: cur.enquiry_id, action: 'update', field: 'stage', oldValue: e.stage, newValue: 'Won',
          reason: `OPR ${cur.gt_number} approved` });
      }
    }));
    return { data: { ok: true } };
  });

  /** Accounts acknowledges an approved order: supplier PO and payment under way. */
  app.post('/api/v1/orders/:id/accounts', async (req) => {
    const ctx = req.auth;
    if (!scopeFor(ctx, 'customer_invoices.create') && !scopeFor(ctx, 'supplier_pos.create')) require_(ctx, 'customer_invoices.create');
    const scope = require_(ctx, 'customer_pos.view');
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ note: longText.nullish() }).strict(), req.body ?? {});
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (cur.status !== 'Approved') throw gateBlocked('Only an approved order goes to accounts.');
      if (cur.accounts_actioned_at) throw gateBlocked('Accounts have already picked this order up.');
      await c.query(`UPDATE gw.customer_pos SET accounts_actioned_at = now(), accounts_actioned_by = $2, accounts_note = $3, updated_at = now()
                      WHERE id = $1`, [id, ctx.userId, b.note ?? null]);
      await audit(c, ctx, { entityType: 'customer_pos', entityId: id, action: 'update', field: 'accounts_actioned_at', reason: b.note ?? undefined });
    }));
    return { data: { ok: true } };
  });

  app.post('/api/v1/orders/:id/cancel', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'customer_pos.edit');
    const { id } = parse(idParam, req.params);
    const { remarks } = parse(z.object({ remarks: z.string().trim().min(3).max(2000) }).strict(), req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadPo(c, ctx, scope, id, true);
      if (['Cancelled', 'Closed'].includes(cur.status)) throw gateBlocked(`This order is already ${cur.status.toLowerCase()}.`);
      if (['Submitted', 'Approved'].includes(cur.status) && !scopeFor(ctx, 'customer_pos.approve')) {
        throw forbidden('A submitted or approved order can be cancelled only by the OPR approver.');
      }
      const proj = await c.query(`SELECT 1 FROM gw.projects WHERE customer_po_id = $1 AND status <> 'Cancelled' LIMIT 1`, [id]);
      if (proj.rows.length) throw gateBlocked('A live project runs on this order. Cancel the project first.');
      await c.query(`UPDATE gw.customer_pos SET status = 'Cancelled', updated_at = now(), updated_by = $2, row_version = row_version + 1 WHERE id = $1`, [id, ctx.userId]);
      await history(c, ctx, id, cur.status, 'Cancelled', remarks);
      await audit(c, ctx, { entityType: 'customer_pos', entityId: id, action: 'update', field: 'status', newValue: 'Cancelled', reason: remarks });
    }));
    return { data: { ok: true } };
  });
}
