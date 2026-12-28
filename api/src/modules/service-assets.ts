/**
 * What a customer is entitled to: AMC and support contracts, licences, and the
 * OEM vendors behind them — Workora's "Customers" group, ported.
 *
 * Contracts and licences are readable by every engineer (entitlement is
 * checked on every call); the money on them is masked by field group:
 * contracts.annual_value is sell_price, licences.cost is supplier_cost.
 *
 * Status on screen is computed, not stored: a contract inside its notice
 * window reads Expiring and one past its end date reads Lapsed, without a
 * nightly job having to have run. The stored status changes only on a real
 * event — a renewal, a termination.
 */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { q, q1, tx } from '../core/db.js';
import type { Row } from '../core/db.js';
import { mask, require_, scopeFor, scopeSql } from '../core/rbac.js';
import { audit } from '../core/audit.js';
import { badRequest, conflict, forbidden, gateBlocked, notFound } from '../core/errors.js';
import { nextNumber } from '../core/numbering.js';
import { config } from '../core/config.js';
import type { AuthCtx, Scope } from '../core/types.js';
import {
  ccy, cursorQ, decodeCursor, encodeCursor, guard, idParam, isoDate, likeTerm, limitQ, longText, money, parse,
  contractInForceSql, text, txCtx, uuid,
} from './_service-shared.js';

const BILLING = ['Monthly', 'Quarterly', 'Half-yearly', 'Annual', 'One-time'] as const;
const CONTRACT_STATUSES = ['Draft', 'Upcoming', 'Active', 'Expiring', 'Renewed', 'Lapsed', 'Terminated'] as const;
const LICENCE_MODELS = ['Subscription', 'Perpetual', 'Term License', 'Enterprise License', 'Named User', 'Device Based',
  'Capacity Based', 'Concurrent', 'Other'] as const;
const LICENCE_TYPES = ['Paid', 'Trial', 'NFR', 'Free'] as const;
const LICENCE_STATUSES = ['Active', 'Expired', 'Renewed', 'Cancelled', 'Suspended'] as const;
/** Workora's expiry reminder steps, in days before expiry. */
const REMINDER_DAYS = [90, 60, 30, 15, 7, 0] as const;

async function companyIdFor(c: pg.PoolClient): Promise<string> {
  const r = await c.query(`SELECT id FROM gw.companies WHERE code = $1 AND is_active`, [config.companyCode]);
  if (!r.rows.length) throw badRequest('no_company', `Company ${config.companyCode} is not set up.`);
  return r.rows[0].id as string;
}

/* ───────────────────────── contracts ───────────────────────── */

const contractFields = {
  customerId: uuid,
  businessTypeId: uuid.nullish(),
  sbuId: uuid.nullish(),
  ownerId: uuid.nullish(),
  title: text(),
  customerReference: text(120).nullish(),
  coverage: longText.nullish(),
  services: z.array(text(120)).max(40).default([]),
  productsCovered: z.array(text(120)).max(80).default([]),
  startDate: isoDate,
  endDate: isoDate,
  renewalNoticeDays: z.number().int().min(0).max(365).default(90),
  annualValue: money.nullish(),
  currency: ccy.default('AED'),
  autoRenew: z.boolean().default(false),
  billingFrequency: z.enum(BILLING).nullish(),
  paymentTerms: text(120).nullish(),
  notes: longText.nullish(),
  status: z.enum(['Draft', 'Active']).default('Active'),
};
const contractCreate = z.object(contractFields).strict();
const contractPatch = z.object({
  businessTypeId: uuid.nullish(),
  sbuId: uuid.nullish(),
  ownerId: uuid.nullish(),
  title: text().optional(),
  customerReference: text(120).nullish(),
  coverage: longText.nullish(),
  services: z.array(text(120)).max(40).optional(),
  productsCovered: z.array(text(120)).max(80).optional(),
  startDate: isoDate.optional(),
  endDate: isoDate.optional(),
  renewalNoticeDays: z.number().int().min(0).max(365).optional(),
  annualValue: money.nullish(),
  currency: ccy.optional(),
  autoRenew: z.boolean().optional(),
  billingFrequency: z.enum(BILLING).nullish(),
  paymentTerms: text(120).nullish(),
  notes: longText.nullish(),
  status: z.enum(['Draft', 'Active', 'Terminated']).optional(),
  rowVersion: z.number().int().positive(),
}).strict();
const contractRenew = z.object({
  startDate: isoDate.optional(),
  endDate: isoDate,
  annualValue: money.nullish(),
  notes: longText.nullish(),
}).strict();
const contractList = z.object({
  status: z.enum([...CONTRACT_STATUSES, 'InForce']).optional(),
  customerId: uuid.optional(),
  sbuId: uuid.optional(),
  expiringWithin: z.coerce.number().int().min(0).max(730).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: limitQ,
  cursor: cursorQ,
});

/** The status a person should see, given today's date. */
const CONTRACT_STATUS_SQL = `CASE
    WHEN c.status IN ('Draft','Renewed','Terminated') THEN c.status
    WHEN c.end_date < current_date THEN 'Lapsed'
    WHEN c.start_date > current_date THEN 'Upcoming'
    WHEN c.end_date - current_date <= c.renewal_notice_days THEN 'Expiring'
    ELSE 'Active' END`;

const CONTRACT_COLS = `
  c.id, c.contract_no, c.title, c.customer_id, cu.name AS customer_name, cu.customer_code,
  c.business_type_id, bt.code AS business_type_code, bt.name AS business_type_name,
  c.sbu_id, s.code AS sbu_code, c.owner_id, o.full_name AS owner_name,
  c.start_date::text AS start_date, c.end_date::text AS end_date, (c.end_date - current_date) AS days_to_expiry,
  c.renewal_notice_days, c.annual_value, c.currency, c.auto_renew, c.billing_frequency, c.payment_terms,
  c.customer_reference, c.coverage, c.services, c.products_covered, c.notes,
  c.status AS stored_status, ${CONTRACT_STATUS_SQL} AS status, c.renewed_from_id, c.row_version,
  (SELECT count(*)::int FROM gw.tickets t WHERE t.contract_id = c.id AND t.status NOT IN ('Resolved','Closed','Cancelled')) AS open_tickets,
  (SELECT count(*)::int FROM gw.licences l WHERE l.contract_id = c.id) AS licence_count`;
const CONTRACT_FROM = `
  FROM gw.contracts c
  JOIN gw.customers cu ON cu.id = c.customer_id
  LEFT JOIN gw.business_types bt ON bt.id = c.business_type_id
  LEFT JOIN gw.sbus s ON s.id = c.sbu_id
  LEFT JOIN gw.employees o ON o.id = c.owner_id`;

const isOwnContract = (ctx: AuthCtx, r: Row) => !!ctx.employeeId && r.owner_id === ctx.employeeId;

async function loadContract(c: pg.PoolClient | null, ctx: AuthCtx, scope: Scope, id: string, lock = false): Promise<Row> {
  const sc = scopeSql(ctx, scope, { alias: 'c', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'contracts' }, 2);
  const sql = `SELECT c.* FROM gw.contracts c WHERE c.id = $1 AND ${sc.sql} ${lock ? 'FOR UPDATE' : ''}`;
  const rows = c ? (await c.query(sql, [id, ...sc.params])).rows : await q(sql, [id, ...sc.params]);
  if (!rows.length) throw notFound('Contract');
  return rows[0] as Row;
}

/* ───────────────────────── licences ───────────────────────── */

const licenceFields = {
  customerId: uuid,
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  productName: text(),
  edition: text(120).nullish(),
  productVersion: text(64).nullish(),
  licenceModel: z.enum(LICENCE_MODELS).default('Subscription'),
  licenceType: z.enum(LICENCE_TYPES).default('Paid'),
  quantity: z.number().positive().max(1e9).default(1),
  purchaseDate: isoDate.nullish(),
  activationDate: isoDate.nullish(),
  startDate: isoDate.nullish(),
  expiryDate: isoDate.nullish(),
  renewalDate: isoDate.nullish(),
  contractId: uuid.nullish(),
  purchaseOrder: text(120).nullish(),
  invoiceReference: text(120).nullish(),
  cost: money.nullish(),
  currency: ccy.default('AED'),
  licenceKey: z.string().trim().max(4000).nullish(),
  sbuId: uuid.nullish(),
  ownerId: uuid.nullish(),
  notes: longText.nullish(),
};
const licenceCreate = z.object(licenceFields).strict();
const licencePatch = z.object({
  manufacturerId: uuid.nullish(),
  productId: uuid.nullish(),
  productName: text().optional(),
  edition: text(120).nullish(),
  productVersion: text(64).nullish(),
  licenceModel: z.enum(LICENCE_MODELS).optional(),
  licenceType: z.enum(LICENCE_TYPES).optional(),
  quantity: z.number().positive().max(1e9).optional(),
  purchaseDate: isoDate.nullish(),
  activationDate: isoDate.nullish(),
  startDate: isoDate.nullish(),
  expiryDate: isoDate.nullish(),
  renewalDate: isoDate.nullish(),
  contractId: uuid.nullish(),
  purchaseOrder: text(120).nullish(),
  invoiceReference: text(120).nullish(),
  cost: money.nullish(),
  currency: ccy.optional(),
  licenceKey: z.string().trim().max(4000).nullish(),
  sbuId: uuid.nullish(),
  ownerId: uuid.nullish(),
  notes: longText.nullish(),
  status: z.enum(['Active', 'Cancelled', 'Suspended']).optional(),
  rowVersion: z.number().int().positive(),
}).strict();
const licenceRenew = z.object({
  startDate: isoDate.optional(),
  expiryDate: isoDate,
  cost: money.nullish(),
  licenceKey: z.string().trim().max(4000).nullish(),
  purchaseOrder: text(120).nullish(),
  invoiceReference: text(120).nullish(),
  quantity: z.number().positive().max(1e9).optional(),
}).strict();
const licenceList = z.object({
  status: z.enum([...LICENCE_STATUSES, 'Expiring']).optional(),
  customerId: uuid.optional(),
  manufacturerId: uuid.optional(),
  contractId: uuid.optional(),
  expiringWithin: z.coerce.number().int().min(0).max(730).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: limitQ,
  cursor: cursorQ,
});

const LICENCE_STATUS_SQL = `CASE
    WHEN l.status <> 'Active' THEN l.status
    WHEN l.expiry_date IS NOT NULL AND l.expiry_date < current_date THEN 'Expired'
    WHEN l.expiry_date IS NOT NULL AND l.expiry_date - current_date <= ${REMINDER_DAYS[0]} THEN 'Expiring'
    ELSE 'Active' END`;
const LICENCE_COLS = `
  l.id, l.licence_no, l.customer_id, cu.name AS customer_name, l.manufacturer_id, m.name AS manufacturer_name,
  l.product_id, l.product_name, l.edition, l.product_version, l.licence_model, l.licence_type, l.quantity,
  l.status AS stored_status, ${LICENCE_STATUS_SQL} AS status,
  l.purchase_date::text AS purchase_date, l.activation_date::text AS activation_date, l.start_date::text AS start_date,
  l.expiry_date::text AS expiry_date, l.renewal_date::text AS renewal_date, (l.expiry_date - current_date) AS days_to_expiry,
  l.contract_id, ct.contract_no, l.purchase_order, l.invoice_reference, l.cost, l.currency, l.licence_key,
  l.sbu_id, s.code AS sbu_code, l.owner_id, o.full_name AS owner_name, l.notes, l.renewed_from_id, l.row_version`;
const LICENCE_FROM = `
  FROM gw.licences l
  JOIN gw.customers cu ON cu.id = l.customer_id
  LEFT JOIN gw.manufacturers m ON m.id = l.manufacturer_id
  LEFT JOIN gw.contracts ct ON ct.id = l.contract_id
  LEFT JOIN gw.sbus s ON s.id = l.sbu_id
  LEFT JOIN gw.employees o ON o.id = l.owner_id`;

async function loadLicence(c: pg.PoolClient, ctx: AuthCtx, scope: Scope, id: string): Promise<Row> {
  const sc = scopeSql(ctx, scope, { alias: 'l', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'licences' }, 2);
  const r = await c.query(`SELECT l.* FROM gw.licences l WHERE l.id = $1 AND ${sc.sql} FOR UPDATE`, [id, ...sc.params]);
  if (!r.rows.length) throw notFound('Licence');
  return r.rows[0] as Row;
}

/* ───────────────────────── vendors ───────────────────────── */

const vendorFields = {
  name: text(),
  country: z.string().length(2).transform((s) => s.toUpperCase()).nullish(),
  category: text(120).nullish(),
  website: text().nullish(),
  supportPortal: text().nullish(),
  supportContact: text().nullish(),
  supportEmail: z.string().trim().email().max(255).nullish(),
  supportPhone: text(64).nullish(),
  dealRegPortal: text().nullish(),
  notes: longText.nullish(),
};
const vendorCreate = z.object(vendorFields).strict();
const vendorPatch = z.object({
  ...Object.fromEntries(Object.entries(vendorFields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])),
  isActive: z.boolean().optional(),
}).strict();

/** Vendors are product master data: the same people who maintain products maintain them. */
function requireVendorWrite(ctx: AuthCtx) {
  if (!scopeFor(ctx, 'products.edit')) throw forbidden('Editing vendors needs product edit rights (procurement or an SBU head).');
}

/* ───────────────────────── routes ───────────────────────── */

export async function serviceAssetRoutes(app: FastifyInstance) {
  app.get('/api/v1/service/meta', async (req) => {
    if (!req.auth) throw forbidden();
    return { data: { billingFrequencies: BILLING, contractStatuses: CONTRACT_STATUSES, licenceModels: LICENCE_MODELS,
      licenceTypes: LICENCE_TYPES, licenceStatuses: LICENCE_STATUSES, reminderDays: REMINDER_DAYS } };
  });

  /* ── contracts ── */
  app.get('/api/v1/contracts', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'contracts.view');
    const f = parse(contractList, req.query);
    const sc = scopeSql(ctx, scope, { alias: 'c', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'contracts' }, 1);
    const params: unknown[] = [...sc.params];
    const where = [sc.sql];
    if (f.customerId) { params.push(f.customerId); where.push(`c.customer_id = $${params.length}`); }
    if (f.sbuId) { params.push(f.sbuId); where.push(`c.sbu_id = $${params.length}`); }
    if (f.status === 'InForce') where.push(contractInForceSql('c'));
    else if (f.status) { params.push(f.status); where.push(`(${CONTRACT_STATUS_SQL}) = $${params.length}`); }
    if (f.expiringWithin !== undefined) {
      params.push(f.expiringWithin);
      where.push(`c.status IN ('Active','Expiring') AND c.end_date BETWEEN current_date AND current_date + $${params.length}::int`);
    }
    if (f.q) {
      params.push(likeTerm(f.q));
      where.push(`(c.contract_no ILIKE $${params.length} OR c.title ILIKE $${params.length} OR cu.name ILIKE $${params.length}
                   OR c.customer_reference ILIKE $${params.length})`);
    }
    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const rows = await q(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM} WHERE ${where.join(' AND ')}
                           ORDER BY c.end_date ASC, c.contract_no LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    return { data: rows.slice(0, f.limit).map((r) => mask(ctx, 'contracts', r, isOwnContract(ctx, r))),
             nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  app.get('/api/v1/contracts/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'contracts.view');
    const { id } = parse(idParam, req.params);
    await loadContract(null, ctx, scope, id);
    const row = await q1(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM} WHERE c.id = $1`, [id]);
    if (!row) throw notFound('Contract');
    const [licences, tickets, sla, chain, renewedBy] = await Promise.all([
      q(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE l.contract_id = $1 ORDER BY l.product_name`, [id]),
      scopeFor(ctx, 'tickets.view')
        ? q(`SELECT t.id, t.ticket_no, t.subject, t.status, t.priority, t.created_at FROM gw.tickets t
              WHERE t.contract_id = $1 ORDER BY t.created_at DESC LIMIT 25`, [id])
        : Promise.resolve(null),
      q(`SELECT id, priority, response_hours, resolution_hours, coverage, effective_from::text AS effective_from
           FROM gw.sla_priority_matrix WHERE contract_id = $1 ORDER BY priority, effective_from DESC`, [id]),
      q(`WITH RECURSIVE prev AS (
           SELECT id, contract_no, start_date, end_date, renewed_from_id, status FROM gw.contracts WHERE id = $1
           UNION ALL
           SELECT c.id, c.contract_no, c.start_date, c.end_date, c.renewed_from_id, c.status
             FROM gw.contracts c JOIN prev p ON c.id = p.renewed_from_id)
         SELECT id, contract_no, start_date::text AS start_date, end_date::text AS end_date, status FROM prev WHERE id <> $1
         ORDER BY start_date DESC`, [id]),
      q1(`SELECT id, contract_no FROM gw.contracts WHERE renewed_from_id = $1`, [id]),
    ]);
    return { data: { ...mask(ctx, 'contracts', row, isOwnContract(ctx, row)),
      licences: licences.map((l) => mask(ctx, 'licences', l, l.owner_id === ctx.employeeId)),
      tickets, slaOverrides: sla, previous: chain, renewedBy } };
  });

  app.post('/api/v1/contracts', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'contracts.create');
    const b = parse(contractCreate, req.body);
    if (b.endDate <= b.startDate) throw badRequest('bad_dates', 'The contract must end after it starts.');
    if (b.annualValue != null && !ctx.fields.has('sell_price') && !ctx.fieldsOwnOnly.has('sell_price')) {
      throw forbidden('Your role cannot set contract values.');
    }
    const ownerId = b.ownerId ?? ctx.employeeId;
    if (scope === 'O' && ownerId !== ctx.employeeId) throw forbidden('You can only create contracts that you own.');
    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cust = await c.query(`SELECT 1 FROM gw.customers WHERE id = $1 AND deleted_at IS NULL`, [b.customerId]);
      if (!cust.rows.length) throw badRequest('unknown_customer', 'That customer does not exist.');
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'contract', companyId, 'CTR', 4);
      const r = await c.query(
        `INSERT INTO gw.contracts (contract_no, company_id, customer_id, business_type_id, sbu_id, owner_id, title,
            customer_reference, coverage, services, products_covered, start_date, end_date, renewal_notice_days,
            annual_value, currency, auto_renew, billing_frequency, payment_terms, notes, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
        [no, companyId, b.customerId, b.businessTypeId ?? null, b.sbuId ?? null, ownerId ?? null, b.title,
         b.customerReference ?? null, b.coverage ?? null, b.services, b.productsCovered, b.startDate, b.endDate,
         b.renewalNoticeDays, b.annualValue ?? null, b.currency, b.autoRenew, b.billingFrequency ?? null,
         b.paymentTerms ?? null, b.notes ?? null, b.status, ctx.userId]);
      await audit(c, ctx, { entityType: 'contracts', entityId: r.rows[0].id, action: 'create' });
      return r.rows[0].id as string;
    }));
    reply.code(201);
    return { data: mask(ctx, 'contracts', (await q1(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM} WHERE c.id = $1`, [id]))!, true) };
  });

  app.patch('/api/v1/contracts/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'contracts.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(contractPatch, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadContract(c, ctx, scope, id, true);
      if (Number(cur.row_version) !== b.rowVersion) throw conflict('stale', 'Someone else changed this contract. Reload it and try again.');
      if (cur.status === 'Renewed') throw gateBlocked('A renewed contract is history. Edit the contract that replaced it.');
      const start = b.startDate ?? String(cur.start_date instanceof Date ? cur.start_date.toISOString().slice(0, 10) : cur.start_date);
      const end = b.endDate ?? String(cur.end_date instanceof Date ? cur.end_date.toISOString().slice(0, 10) : cur.end_date);
      if (end <= start) throw badRequest('bad_dates', 'The contract must end after it starts.');
      const own = cur.owner_id === ctx.employeeId;
      if (b.annualValue !== undefined && !ctx.fields.has('sell_price') && !(own && ctx.fieldsOwnOnly.has('sell_price'))) {
        throw forbidden('Your role cannot set contract values.');
      }
      if (b.ownerId !== undefined && b.ownerId !== cur.owner_id && scope === 'O') {
        throw forbidden('Only a manager can hand a contract to someone else.');
      }
      const map: Record<string, string> = { businessTypeId: 'business_type_id', sbuId: 'sbu_id', ownerId: 'owner_id',
        title: 'title', customerReference: 'customer_reference', coverage: 'coverage', services: 'services',
        productsCovered: 'products_covered', startDate: 'start_date', endDate: 'end_date',
        renewalNoticeDays: 'renewal_notice_days', annualValue: 'annual_value', currency: 'currency', autoRenew: 'auto_renew',
        billingFrequency: 'billing_frequency', paymentTerms: 'payment_terms', notes: 'notes', status: 'status' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()', 'row_version = row_version + 1');
      params.push(id);
      await c.query(`UPDATE gw.contracts SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }));
    const row = (await q1(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM} WHERE c.id = $1`, [id]))!;
    return { data: mask(ctx, 'contracts', row, isOwnContract(ctx, row)) };
  });

  /**
   * Renewal is a new contract, linked back. The old one keeps every field as
   * it was and reads Renewed; its SLA overrides are carried forward so the
   * customer's commitments do not silently revert to the standard matrix.
   */
  app.post('/api/v1/contracts/:id/renew', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'contracts.create');
    const { id } = parse(idParam, req.params);
    const b = parse(contractRenew, req.body);
    const newId = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadContract(c, ctx, scope, id, true);
      if (['Renewed', 'Terminated', 'Draft'].includes(cur.status)) throw gateBlocked(`A ${cur.status.toLowerCase()} contract cannot be renewed.`);
      const oldEnd = cur.end_date instanceof Date ? cur.end_date : new Date(cur.end_date);
      const nextDay = new Date(oldEnd.getTime() + 86_400_000).toISOString().slice(0, 10);
      const start = b.startDate ?? nextDay;
      if (b.endDate <= start) throw badRequest('bad_dates', 'The renewed contract must end after it starts.');
      if (b.annualValue != null && !ctx.fields.has('sell_price') && !(cur.owner_id === ctx.employeeId && ctx.fieldsOwnOnly.has('sell_price'))) {
        throw forbidden('Your role cannot set contract values.');
      }
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'contract', companyId, 'CTR', 4);
      const r = await c.query(
        `INSERT INTO gw.contracts (contract_no, company_id, customer_id, customer_po_id, business_type_id, sbu_id, owner_id,
            title, customer_reference, coverage, services, products_covered, start_date, end_date, renewal_notice_days,
            annual_value, currency, auto_renew, billing_frequency, payment_terms, notes, status, renewed_from_id, created_by)
         SELECT $2, company_id, customer_id, NULL, business_type_id, sbu_id, owner_id, title, NULL, coverage, services,
                products_covered, $3, $4, renewal_notice_days, COALESCE($5, annual_value), currency, auto_renew,
                billing_frequency, payment_terms, COALESCE($6, notes), 'Active', id, $7
           FROM gw.contracts WHERE id = $1
         RETURNING id`, [id, no, start, b.endDate, b.annualValue ?? null, b.notes ?? null, ctx.userId]);
      const nid = r.rows[0].id as string;
      void companyId;
      await c.query(`UPDATE gw.contracts SET status = 'Renewed', updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id]);
      await c.query(
        `INSERT INTO gw.sla_priority_matrix (contract_id, priority, response_hours, resolution_hours, coverage, calendar_id, effective_from)
         SELECT DISTINCT ON (priority) $2, priority, response_hours, resolution_hours, coverage, calendar_id, $3::date
           FROM gw.sla_priority_matrix WHERE contract_id = $1 ORDER BY priority, effective_from DESC`, [id, nid, start]);
      await c.query(
        `INSERT INTO gw.contract_renewals (contract_id, renewal_due_date, outcome, new_contract_id) VALUES ($1,$2,'Renewed',$3)`,
        [id, oldEnd.toISOString().slice(0, 10), nid]);
      await audit(c, ctx, { entityType: 'contracts', entityId: id, action: 'update', field: 'status', newValue: 'Renewed', reason: `Renewed as ${no}` });
      return nid;
    }));
    reply.code(201);
    const row = (await q1(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM} WHERE c.id = $1`, [newId]))!;
    return { data: mask(ctx, 'contracts', row, isOwnContract(ctx, row)) };
  });

  /* ── licences ── */
  app.get('/api/v1/licences', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'licences.view');
    const f = parse(licenceList, req.query);
    const sc = scopeSql(ctx, scope, { alias: 'l', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'licences' }, 1);
    const params: unknown[] = [...sc.params];
    const where = [sc.sql];
    if (f.customerId) { params.push(f.customerId); where.push(`l.customer_id = $${params.length}`); }
    if (f.manufacturerId) { params.push(f.manufacturerId); where.push(`l.manufacturer_id = $${params.length}`); }
    if (f.contractId) { params.push(f.contractId); where.push(`l.contract_id = $${params.length}`); }
    if (f.status) { params.push(f.status); where.push(`(${LICENCE_STATUS_SQL}) = $${params.length}`); }
    if (f.expiringWithin !== undefined) {
      params.push(f.expiringWithin);
      where.push(`l.status = 'Active' AND l.expiry_date BETWEEN current_date AND current_date + $${params.length}::int`);
    }
    if (f.q) {
      params.push(likeTerm(f.q));
      where.push(`(l.licence_no ILIKE $${params.length} OR l.product_name ILIKE $${params.length} OR cu.name ILIKE $${params.length}
                   OR m.name ILIKE $${params.length} OR l.purchase_order ILIKE $${params.length})`);
    }
    const offset = decodeCursor(f.cursor);
    params.push(f.limit + 1, offset);
    const rows = await q(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE ${where.join(' AND ')}
                           ORDER BY l.expiry_date ASC NULLS LAST, l.licence_no LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const more = rows.length > f.limit;
    return { data: rows.slice(0, f.limit).map((r) => mask(ctx, 'licences', r, r.owner_id === ctx.employeeId)),
             nextCursor: more ? encodeCursor(offset + f.limit) : null };
  });

  app.get('/api/v1/licences/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'licences.view');
    const { id } = parse(idParam, req.params);
    const sc = scopeSql(ctx, scope, { alias: 'l', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'licences' }, 2);
    const row = await q1(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE l.id = $1 AND ${sc.sql}`, [id, ...sc.params]);
    if (!row) throw notFound('Licence');
    const [chain, renewedBy, tickets] = await Promise.all([
      q(`WITH RECURSIVE prev AS (
           SELECT id, licence_no, start_date, expiry_date, renewed_from_id, status FROM gw.licences WHERE id = $1
           UNION ALL
           SELECT l.id, l.licence_no, l.start_date, l.expiry_date, l.renewed_from_id, l.status
             FROM gw.licences l JOIN prev p ON l.id = p.renewed_from_id)
         SELECT id, licence_no, start_date::text AS start_date, expiry_date::text AS expiry_date, status FROM prev WHERE id <> $1
         ORDER BY expiry_date DESC NULLS LAST`, [id]),
      q1(`SELECT id, licence_no FROM gw.licences WHERE renewed_from_id = $1`, [id]),
      scopeFor(ctx, 'tickets.view')
        ? q(`SELECT id, ticket_no, subject, status, priority FROM gw.tickets WHERE licence_id = $1 ORDER BY created_at DESC LIMIT 25`, [id])
        : Promise.resolve(null),
    ]);
    return { data: { ...mask(ctx, 'licences', row, row.owner_id === ctx.employeeId), previous: chain, renewedBy, tickets } };
  });

  app.post('/api/v1/licences', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'licences.create');
    const b = parse(licenceCreate, req.body);
    if (b.expiryDate && b.startDate && b.expiryDate < b.startDate) throw badRequest('bad_dates', 'The licence expires before it starts.');
    if (b.cost != null && !ctx.fields.has('supplier_cost')) throw forbidden('Your role cannot record what a licence cost.');
    const ownerId = b.ownerId ?? ctx.employeeId;
    if (scope === 'O' && ownerId !== ctx.employeeId) throw forbidden('You can only create licences that you own.');
    const id = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      if (b.contractId) {
        const ok = await c.query(`SELECT 1 FROM gw.contracts WHERE id = $1 AND customer_id = $2`, [b.contractId, b.customerId]);
        if (!ok.rows.length) throw badRequest('wrong_customer', 'That contract belongs to another customer.');
      }
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'licence', companyId, 'LIC', 4);
      const r = await c.query(
        `INSERT INTO gw.licences (licence_no, company_id, customer_id, manufacturer_id, product_id, product_name, edition,
            product_version, licence_model, licence_type, quantity, purchase_date, activation_date, start_date, expiry_date,
            renewal_date, contract_id, purchase_order, invoice_reference, cost, currency, licence_key, sbu_id, owner_id,
            notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING id`,
        [no, companyId, b.customerId, b.manufacturerId ?? null, b.productId ?? null, b.productName, b.edition ?? null,
         b.productVersion ?? null, b.licenceModel, b.licenceType, b.quantity, b.purchaseDate ?? null,
         b.activationDate ?? null, b.startDate ?? null, b.expiryDate ?? null, b.renewalDate ?? null, b.contractId ?? null,
         b.purchaseOrder ?? null, b.invoiceReference ?? null, b.cost ?? null, b.currency, b.licenceKey ?? null,
         b.sbuId ?? null, ownerId ?? null, b.notes ?? null, ctx.userId]);
      await audit(c, ctx, { entityType: 'licences', entityId: r.rows[0].id, action: 'create' });
      return r.rows[0].id as string;
    }));
    reply.code(201);
    const row = (await q1(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE l.id = $1`, [id]))!;
    return { data: mask(ctx, 'licences', row, true) };
  });

  app.patch('/api/v1/licences/:id', async (req) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'licences.edit');
    const { id } = parse(idParam, req.params);
    const b = parse(licencePatch, req.body);
    await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadLicence(c, ctx, scope, id);
      if (Number(cur.row_version) !== b.rowVersion) throw conflict('stale', 'Someone else changed this licence. Reload it and try again.');
      if (cur.status === 'Renewed') throw gateBlocked('A renewed licence is history. Edit the licence that replaced it.');
      if (b.cost !== undefined && !ctx.fields.has('supplier_cost')) throw forbidden('Your role cannot record what a licence cost.');
      if (b.contractId) {
        const ok = await c.query(`SELECT 1 FROM gw.contracts WHERE id = $1 AND customer_id = $2`, [b.contractId, cur.customer_id]);
        if (!ok.rows.length) throw badRequest('wrong_customer', 'That contract belongs to another customer.');
      }
      const map: Record<string, string> = { manufacturerId: 'manufacturer_id', productId: 'product_id', productName: 'product_name',
        edition: 'edition', productVersion: 'product_version', licenceModel: 'licence_model', licenceType: 'licence_type',
        quantity: 'quantity', purchaseDate: 'purchase_date', activationDate: 'activation_date', startDate: 'start_date',
        expiryDate: 'expiry_date', renewalDate: 'renewal_date', contractId: 'contract_id', purchaseOrder: 'purchase_order',
        invoiceReference: 'invoice_reference', cost: 'cost', currency: 'currency', licenceKey: 'licence_key', sbuId: 'sbu_id',
        ownerId: 'owner_id', notes: 'notes', status: 'status' };
      const sets: string[] = []; const params: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        const v = (b as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
      sets.push('updated_at = now()', 'row_version = row_version + 1');
      params.push(id);
      await c.query(`UPDATE gw.licences SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }));
    const row = (await q1(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE l.id = $1`, [id]))!;
    return { data: mask(ctx, 'licences', row, row.owner_id === ctx.employeeId) };
  });

  /** Workora's rule: renewing creates a new licence and the old one reads Renewed, with its history intact. */
  app.post('/api/v1/licences/:id/renew', async (req, reply) => {
    const ctx = req.auth;
    const scope = require_(ctx, 'licences.create');
    const { id } = parse(idParam, req.params);
    const b = parse(licenceRenew, req.body);
    if (b.cost != null && !ctx.fields.has('supplier_cost')) throw forbidden('Your role cannot record what a licence cost.');
    const newId = await guard(() => tx(txCtx(ctx, scope), async (c) => {
      const cur = await loadLicence(c, ctx, scope, id);
      if (cur.status !== 'Active' && cur.status !== 'Expired') throw gateBlocked(`A ${cur.status.toLowerCase()} licence cannot be renewed.`);
      const prevEnd = cur.expiry_date ? (cur.expiry_date instanceof Date ? cur.expiry_date : new Date(cur.expiry_date)) : null;
      const start = b.startDate ?? (prevEnd ? new Date(prevEnd.getTime() + 86_400_000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
      if (b.expiryDate < start) throw badRequest('bad_dates', 'The renewed licence expires before it starts.');
      const companyId = await companyIdFor(c);
      const no = await nextNumber(c, 'licence', companyId, 'LIC', 4);
      const r = await c.query(
        `INSERT INTO gw.licences (licence_no, company_id, customer_id, manufacturer_id, product_id, product_name, edition,
            product_version, licence_model, licence_type, quantity, start_date, expiry_date, contract_id, purchase_order,
            invoice_reference, cost, currency, licence_key, sbu_id, owner_id, notes, renewed_from_id, created_by)
         SELECT $2, company_id, customer_id, manufacturer_id, product_id, product_name, edition, product_version,
                licence_model, licence_type, COALESCE($3, quantity), $4, $5, contract_id, $6, $7, $8, currency,
                COALESCE($9, licence_key), sbu_id, owner_id, notes, id, $10
           FROM gw.licences WHERE id = $1 RETURNING id`,
        [id, no, b.quantity ?? null, start, b.expiryDate, b.purchaseOrder ?? null, b.invoiceReference ?? null,
         b.cost ?? null, b.licenceKey ?? null, ctx.userId]);
      void companyId;
      await c.query(`UPDATE gw.licences SET status = 'Renewed', updated_at = now(), row_version = row_version + 1 WHERE id = $1`, [id]);
      await audit(c, ctx, { entityType: 'licences', entityId: id, action: 'update', field: 'status', newValue: 'Renewed', reason: `Renewed as ${no}` });
      return r.rows[0].id as string;
    }));
    reply.code(201);
    const row = (await q1(`SELECT ${LICENCE_COLS} ${LICENCE_FROM} WHERE l.id = $1`, [newId]))!;
    return { data: mask(ctx, 'licences', row, row.owner_id === ctx.employeeId) };
  });

  /* ── what is coming up for renewal ── */
  app.get('/api/v1/service/expiring', async (req) => {
    const ctx = req.auth;
    const f = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }), req.query);
    const cScope = scopeFor(ctx, 'contracts.view');
    const lScope = scopeFor(ctx, 'licences.view');
    if (!cScope && !lScope) require_(ctx, 'contracts.view');
    let contracts: Row[] = [];
    let licences: Row[] = [];
    if (cScope) {
      const sc = scopeSql(ctx, cScope, { alias: 'c', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'contracts' }, 2);
      contracts = (await q(`SELECT ${CONTRACT_COLS} ${CONTRACT_FROM}
          WHERE c.status IN ('Active','Expiring') AND c.end_date <= current_date + $1::int AND c.end_date >= current_date - 30
            AND ${sc.sql} ORDER BY c.end_date`, [f.days, ...sc.params]))
        .map((r) => mask(ctx, 'contracts', r, isOwnContract(ctx, r)));
    }
    if (lScope) {
      const sc = scopeSql(ctx, lScope, { alias: 'l', ownerCol: 'owner_id', sbuCol: 'sbu_id', entity: 'licences' }, 2);
      licences = (await q(`SELECT ${LICENCE_COLS} ${LICENCE_FROM}
          WHERE l.status = 'Active' AND l.expiry_date <= current_date + $1::int AND l.expiry_date >= current_date - 30
            AND ${sc.sql} ORDER BY l.expiry_date`, [f.days, ...sc.params]))
        .map((r) => mask(ctx, 'licences', r, r.owner_id === ctx.employeeId));
    }
    return { data: { days: f.days, reminderDays: REMINDER_DAYS, contracts, licences } };
  });

  /* ── vendors (OEMs) ── */
  app.get('/api/v1/vendors', async (req) => {
    const ctx = req.auth;
    if (!ctx) throw forbidden();
    const f = parse(z.object({ q: z.string().trim().min(1).max(100).optional(), active: z.enum(['true', 'false', 'all']).default('true') }), req.query);
    const params: unknown[] = [];
    const where = ['TRUE'];
    if (f.active !== 'all') { params.push(f.active === 'true'); where.push(`m.is_active = $${params.length}`); }
    if (f.q) { params.push(likeTerm(f.q)); where.push(`(m.name ILIKE $${params.length} OR m.category ILIKE $${params.length})`); }
    const rows = await q(
      `SELECT m.id, m.name, m.country, m.category, m.website, m.support_portal, m.support_contact, m.support_email,
              m.support_phone, m.deal_reg_portal, m.notes, m.is_active,
              (SELECT count(*)::int FROM gw.products p WHERE p.manufacturer_id = m.id) AS product_count,
              (SELECT count(*)::int FROM gw.licences l WHERE l.manufacturer_id = m.id AND l.status = 'Active') AS active_licences,
              (SELECT count(*)::int FROM gw.tickets t WHERE t.manufacturer_id = m.id AND t.status NOT IN ('Resolved','Closed','Cancelled')) AS open_tickets
         FROM gw.manufacturers m WHERE ${where.join(' AND ')} ORDER BY m.name`, params);
    return { data: rows };
  });

  app.get('/api/v1/vendors/:id', async (req) => {
    if (!req.auth) throw forbidden();
    const { id } = parse(idParam, req.params);
    const v = await q1(`SELECT * FROM gw.manufacturers WHERE id = $1`, [id]);
    if (!v) throw notFound('Vendor');
    const products = await q(
      `SELECT p.id, p.name, p.description, p.current_version, p.documentation_url, p.is_active, tc.name AS category_name,
              (SELECT count(*)::int FROM gw.product_skus k WHERE k.product_id = p.id) AS sku_count
         FROM gw.products p LEFT JOIN gw.technology_categories tc ON tc.id = p.category_id
        WHERE p.manufacturer_id = $1 ORDER BY p.name`, [id]);
    return { data: { ...v, products } };
  });

  app.post('/api/v1/vendors', async (req, reply) => {
    const ctx = req.auth;
    requireVendorWrite(ctx);
    const b = parse(vendorCreate, req.body);
    const row = await guard(() => tx(txCtx(ctx, 'A'), async (c) => {
      const r = await c.query(
        `INSERT INTO gw.manufacturers (name, country, category, website, support_portal, support_contact, support_email,
            support_phone, deal_reg_portal, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [b.name, b.country ?? null, b.category ?? null, b.website ?? null, b.supportPortal ?? null, b.supportContact ?? null,
         b.supportEmail ?? null, b.supportPhone ?? null, b.dealRegPortal ?? null, b.notes ?? null]);
      await audit(c, ctx, { entityType: 'manufacturers', entityId: r.rows[0].id, action: 'create' });
      return r.rows[0];
    }));
    reply.code(201);
    return { data: row };
  });

  app.patch('/api/v1/vendors/:id', async (req) => {
    const ctx = req.auth;
    requireVendorWrite(ctx);
    const { id } = parse(idParam, req.params);
    const b = parse(vendorPatch, req.body) as Record<string, unknown>;
    const map: Record<string, string> = { name: 'name', country: 'country', category: 'category', website: 'website',
      supportPortal: 'support_portal', supportContact: 'support_contact', supportEmail: 'support_email',
      supportPhone: 'support_phone', dealRegPortal: 'deal_reg_portal', notes: 'notes', isActive: 'is_active' };
    const sets: string[] = []; const params: unknown[] = [];
    for (const [k, col] of Object.entries(map)) {
      if (b[k] !== undefined) { params.push(b[k]); sets.push(`${col} = $${params.length}`); }
    }
    if (!sets.length) throw badRequest('nothing_to_change', 'Send at least one field to change.');
    const row = await guard(() => tx(txCtx(ctx, 'A'), async (c) => {
      params.push(id);
      const r = await c.query(`UPDATE gw.manufacturers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
      if (!r.rows.length) throw notFound('Vendor');
      await audit(c, ctx, { entityType: 'manufacturers', entityId: id, action: 'update' });
      return r.rows[0];
    }));
    return { data: row };
  });
}
