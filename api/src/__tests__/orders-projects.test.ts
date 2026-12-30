/**
 * Customer PO / OPR and projects, end to end:
 * record a PO against an approved quotation, check it, raise the OPR with a
 * GT number, decide it, hand it to accounts, open a project, run it with
 * tasks and timesheets, and close it on the customer's sign-off — or by an
 * override only Siva or Chockas may give.
 */
import './env.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers.js';
import { checkPo, type CheckInput } from '../modules/orders.js';
import { canMove } from '../modules/projects.js';

const ADMIN = 'siva@greenware.ae';
const OWNER = 'naveen@greenware.ae';        // SALES, account manager on the enquiry
const PROC = 'bineesh@greenware.ae';        // PROCUREMENT: prepares OPRs
const ACCOUNTS = 'sangeetha@greenware.ae';
const PM = 'aishwarya@greenware.ae';
const SALES_MGR = 'chockas@greenware.ae';
const ENG = 'anand@greenware.ae';
const OTHER_ENG = 'thousif@greenware.ae';
const HEAD = 'fayaz@greenware.ae';

const today = new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);
const days = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
after(() => H.closePool());

/* ═════════════════════════ 1. the PO check, pure ═════════════════════════ */

describe('PO against quotation check', () => {
  const base = (o: Partial<CheckInput> = {}): CheckInput => ({
    poCurrency: 'AED', quoteCurrency: 'AED', quoteStatus: 'Approved', quoteValidUntil: null, poDate: today, poReceivedDate: today, today,
    quoteTotal: 1000, duplicatePoNumber: false, hardFloorPct: 3, holdProductPct: 5, holdServicePct: 40,
    lines: [{ id: 'a', line_no: 1, description: 'Switch', line_type: 'Product', quotation_line_id: 'q1', quantity: 2, unit_price: 500,
              unit_cost: 400, quoted_quantity: 2, quoted_unit_price: 500 }], ...o,
  });

  test('a PO that matches its quotation has no flags', () => {
    const r = checkPo(base());
    assert.deepEqual(r.flags, []);
    assert.equal(r.totals.marginPct, 20);
  });

  test('price below quote and quantity above quote are holds; below-quote quantity is information', () => {
    const r = checkPo(base({ lines: [
      { id: 'a', line_no: 1, description: 'Switch', line_type: 'Product', quotation_line_id: 'q1', quantity: 3, unit_price: 450, unit_cost: 400, quoted_quantity: 2, quoted_unit_price: 500 },
    ] }));
    const codes = r.flags.map((f) => f.code);
    assert.ok(codes.includes('QTY_ABOVE_QUOTE') && codes.includes('PRICE_BELOW_QUOTE') && codes.includes('TOTAL_DIFFERS'));
    assert.equal(r.flags.find((f) => f.code === 'PRICE_BELOW_QUOTE')!.severity, 'hold');
  });

  test('margin under the floor blocks; under the hold lines holds (5% product, 40% service)', () => {
    const r = checkPo(base({ quoteTotal: 1100, lines: [
      { id: 'a', line_no: 1, description: 'Server', line_type: 'Product', quotation_line_id: 'q1', quantity: 1, unit_price: 1000, unit_cost: 990, quoted_quantity: 1, quoted_unit_price: 1000 },
      { id: 'b', line_no: 2, description: 'Install', line_type: 'Service', quotation_line_id: 'q2', quantity: 1, unit_price: 100, unit_cost: 70, quoted_quantity: 1, quoted_unit_price: 100 },
    ] }));
    const by = Object.fromEntries(r.flags.map((f) => [f.code, f.severity]));
    assert.equal(by.MARGIN_BELOW_FLOOR, undefined, '(10 + 30) / 1100 = 3.64%, above the 3% floor');
    assert.equal(by.PRODUCT_MARGIN_LOW, 'hold');        // 1%
    assert.equal(by.SERVICE_MARGIN_LOW, 'hold');        // 30%
    const low = checkPo(base({ lines: [{ ...base().lines[0], unit_cost: 490 }] }));   // 2%
    assert.equal(low.flags.find((f) => f.code === 'MARGIN_BELOW_FLOOR')?.severity, 'block');
  });

  test('currency mismatch, unapproved quote, an unquoted line and a duplicate PO number are holds', () => {
    const r = checkPo(base({ poCurrency: 'USD', quoteStatus: 'Draft', duplicatePoNumber: true, lines: [
      ...base().lines,
      { id: 'x', line_no: 2, description: 'Extra cable', line_type: 'Product', quotation_line_id: null, quantity: 1, unit_price: 10, unit_cost: 0, quoted_quantity: null, quoted_unit_price: null },
    ] }));
    const holds = r.flags.filter((f) => f.severity === 'hold').map((f) => f.code).sort();
    assert.deepEqual(holds, ['CURRENCY_MISMATCH', 'DUPLICATE_PO_NUMBER', 'EXTRA_LINE', 'QUOTE_NOT_APPROVED']);
  });

  test('nothing ordered is a block', () => {
    const r = checkPo(base({ lines: [{ ...base().lines[0], quantity: 0 }] }));
    assert.ok(r.flags.some((f) => f.code === 'EMPTY' && f.severity === 'block'));
  });
});

describe('project status moves', () => {
  test('sign-off and completion only by their own paths', () => {
    assert.equal(canMove('InProgress', 'SignedOff'), false);
    assert.equal(canMove('InProgress', 'Completed'), false);
    assert.equal(canMove('SignedOff', 'Completed'), true);
    assert.equal(canMove('Created', 'InProgress'), true);
    assert.equal(canMove('Completed', 'InProgress'), false);
    assert.equal(canMove('Cancelled', 'Planning'), false);
  });
});

/* ═════════════════════════ 2. through the API ═════════════════════════ */

describe('order to project, end to end', () => {
  let m: H.Masters;
  const t: Record<string, string> = {};
  let versionId: string;
  let enquiryId: string;
  let poId: string;
  let gt: string;
  let projectId: string;

  before(async () => {
    m = await H.masters();
    for (const e of [ADMIN, OWNER, PROC, ACCOUNTS, PM, SALES_MGR, ENG, OTHER_ENG, HEAD]) t[e] = await H.login(e);
    const enq = await H.createEnquiry(OWNER, m, { title: `OPR test ${H.STAMP}`, sbuCode: 'SBU2' });
    enquiryId = enq.id;
    const quote = await H.createQuotation(ADMIN, enq.id, [
      { quantity: 2, unitPrice: 1000, unitCost: 600 },
      { quantity: 1, unitPrice: 400, unitCost: 300 },
    ]);
    versionId = quote.versionId;
    const s = await H.post(`/api/v1/quotation-versions/${versionId}/submit`, t[ADMIN], {});
    assert.equal(s.status, 200, JSON.stringify(s.body));
  });

  test('procurement records the PO; lines and booked cost come from the quotation', async () => {
    const q = await H.get(`/api/v1/orders/quotable?q=${encodeURIComponent(H.STAMP)}`, t[PROC]);
    assert.ok(q.body.data.some((x: any) => x.quotation_version_id === versionId));
    const r = await H.post('/api/v1/orders', t[PROC], {
      quotationVersionId: versionId, customerPoNumber: `CUST-${H.STAMP}`, poDate: today, paymentTermsDays: 45,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    poId = r.body.data.id;
    assert.equal(r.body.data.status, 'Draft');
    assert.equal(Number(r.body.data.po_amount), 2400);
    const d = (await H.get(`/api/v1/orders/${poId}`, t[PROC])).body.data;
    assert.equal(d.lines.length, 2);
    assert.equal(Number(d.booked_cost), 1500, 'procurement sees cost');
    assert.ok(!('booked_margin_pct' in d), 'procurement does not see margin');
    assert.ok(d.sow, 'SOW v1 is created with the PO');
    assert.deepEqual(d.check.flags, []);
  });

  test('sales sees their own order with margin but not cost; an engineer elsewhere does not see it', async () => {
    const d = (await H.get(`/api/v1/orders/${poId}`, t[OWNER])).body.data;
    assert.ok('booked_margin_pct' in d);
    assert.ok(!('booked_cost' in d));
    assert.equal((await H.get(`/api/v1/orders/${poId}`, t[OTHER_ENG])).status, 404);
  });

  test('editing a line to below the quoted price raises a hold on the live check', async () => {
    const d = (await H.get(`/api/v1/orders/${poId}`, t[PROC])).body.data;
    const line = d.lines[0];
    assert.equal((await H.call('PATCH', `/api/v1/order-lines/${line.id}`, { token: t[PROC], body: { unitPrice: 950 } })).status, 200);
    const after = (await H.get(`/api/v1/orders/${poId}`, t[PROC])).body.data;
    assert.ok(after.check.flags.some((f: any) => f.code === 'PRICE_BELOW_QUOTE' && f.severity === 'hold'));
    assert.equal(Number(after.po_amount), 2300);
  });

  test('submitting raises the OPR: a GT number, a frozen check, no more edits', async () => {
    const r = await H.post(`/api/v1/orders/${poId}/submit`, t[PROC], {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    gt = r.body.data.gtNumber;
    assert.match(gt, /^GT\d{2}-\d{4,5}$/);
    const d = (await H.get(`/api/v1/orders/${poId}`, t[PROC])).body.data;
    assert.equal(d.status, 'Submitted');
    assert.equal(d.checkIsFrozen, true);
    const line = d.lines[0];
    assert.equal((await H.call('PATCH', `/api/v1/order-lines/${line.id}`, { token: t[PROC], body: { unitPrice: 1 } })).status, 422);
  });

  test('only the approver decides; holds need a reason; approval wins the enquiry', async () => {
    assert.equal((await H.post(`/api/v1/orders/${poId}/decide`, t[PROC], { decision: 'approve' })).status, 403);
    assert.equal((await H.post(`/api/v1/orders/${poId}/decide`, t[ADMIN], { decision: 'approve' })).status, 400, 'a hold needs a reason');
    const r = await H.post(`/api/v1/orders/${poId}/decide`, t[ADMIN], { decision: 'approve', remarks: 'Customer negotiated; margin still fine.' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const e = await H.sql1<{ stage: string }>(`SELECT stage FROM gw.enquiries WHERE id = $1`, [enquiryId]);
    assert.equal(e!.stage, 'Won');
    const hist = (await H.get(`/api/v1/orders/${poId}`, t[ADMIN])).body.data.history.map((h: any) => h.to_status);
    assert.deepEqual(hist, ['Draft', 'Submitted', 'Approved']);
  });

  test('accounts pick the approved order up once', async () => {
    const q = await H.get('/api/v1/orders?view=accounts', t[ACCOUNTS]);
    assert.ok(q.body.data.some((x: any) => x.id === poId));
    assert.equal((await H.post(`/api/v1/orders/${poId}/accounts`, t[ACCOUNTS], { note: 'Supplier PO raised' })).status, 200);
    assert.equal((await H.post(`/api/v1/orders/${poId}/accounts`, t[ACCOUNTS], {})).status, 422);
  });

  test('a returned OPR goes back for edits and keeps its GT number on resubmit', async () => {
    const enq2 = await H.createEnquiry(OWNER, m, { title: `OPR return ${H.STAMP}` });
    const quote = await H.createQuotation(ADMIN, enq2.id, [{ quantity: 1, unitPrice: 2000, unitCost: 1000 }]);
    await H.post(`/api/v1/quotation-versions/${quote.versionId}/submit`, t[ADMIN], {});
    const po = (await H.post('/api/v1/orders', t[OWNER], { quotationVersionId: quote.versionId, customerPoNumber: `CUST-B-${H.STAMP}`, poDate: today })).body.data;
    const g = (await H.post(`/api/v1/orders/${po.id}/submit`, t[OWNER], {})).body.data.gtNumber;
    assert.equal((await H.post(`/api/v1/orders/${po.id}/decide`, t[ADMIN], { decision: 'return' })).status, 400, 'returning needs a reason');
    assert.equal((await H.post(`/api/v1/orders/${po.id}/decide`, t[ADMIN], { decision: 'return', remarks: 'Attach the signed PO.' })).status, 200);
    const again = await H.post(`/api/v1/orders/${po.id}/submit`, t[OWNER], {});
    assert.equal(again.body.data.gtNumber, g);
    assert.equal((await H.post(`/api/v1/orders/${po.id}/cancel`, t[OWNER], { remarks: 'Duplicate' })).status, 403, 'a submitted OPR is cancelled by the approver');
    assert.equal((await H.post(`/api/v1/orders/${po.id}/cancel`, t[ADMIN], { remarks: 'Duplicate of the first order' })).status, 200);
  });

  test('a PM opens the project on the approved order with billing milestones', async () => {
    const pmEmp = m.employees[PM];
    const over = await H.post('/api/v1/projects', t[PM], { customerPoId: poId, projectManagerId: pmEmp, startDate: today, endDate: days(30), agreedDays: 10,
      milestones: [{ name: 'Design', isBillingMilestone: true, billingPct: 60 }, { name: 'Go-live', isBillingMilestone: true, billingPct: 50 }] });
    assert.equal(over.status, 400, 'billing over 100%');
    const notMe = await H.post('/api/v1/projects', t[PM], { customerPoId: poId, projectManagerId: m.employees['dhivya@greenware.ae'], startDate: today, endDate: days(30), agreedDays: 10 });
    assert.equal(notMe.status, 403, 'a PM opens projects as their own PM');
    const r = await H.post('/api/v1/projects', t[PM], { customerPoId: poId, projectManagerId: pmEmp, startDate: today, endDate: days(30), agreedDays: 10,
      milestones: [{ name: 'Design', isBillingMilestone: true, billingPct: 30 }, { name: 'Go-live', dueDate: days(30), isBillingMilestone: true, billingPct: 70 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    projectId = r.body.data.id;
    assert.equal(r.body.data.opr_number, gt);
    const d = (await H.get(`/api/v1/projects/${projectId}`, t[PM])).body.data;
    assert.equal(d.milestones.length, 2);
    assert.equal(d.baselines.length, 1);
  });

  test('tasks, assignee updates, and timesheets with approval', async () => {
    const add = await H.post(`/api/v1/projects/${projectId}/tasks`, t[PM], { name: 'Install backup server', assignedTo: m.employees[ENG], dueDate: days(7), estimatedDays: 2 });
    assert.equal(add.status, 201, JSON.stringify(add.body));
    const d = (await H.get(`/api/v1/projects/${projectId}`, t[ENG])).body.data;
    assert.ok(d.team.some((x: any) => x.employee_id === m.employees[ENG]), 'the assignee joins the team');
    const task = d.tasks[0];
    assert.equal((await H.call('PATCH', `/api/v1/project-tasks/${task.id}`, { token: t[ENG], body: { name: 'Renamed' } })).status, 403);
    assert.equal((await H.call('PATCH', `/api/v1/project-tasks/${task.id}`, { token: t[ENG], body: { pctComplete: 50, status: 'InProgress' } })).status, 200);

    const te = await H.post('/api/v1/timesheets', t[ENG], { projectId, taskId: task.id, workDate: today, hours: 6, notes: 'Racked and cabled' });
    assert.equal(te.status, 201, JSON.stringify(te.body));
    assert.equal((await H.post('/api/v1/timesheets', t[OTHER_ENG], { projectId, workDate: today, hours: 2 })).status, 403, 'not on the project');
    assert.equal((await H.post('/api/v1/timesheets', t[ENG], { projectId, workDate: days(1), hours: 2 })).status, 400, 'no future time');
    const pending = (await H.get('/api/v1/timesheets?pending=true', t[PM])).body.data;
    assert.ok(pending.some((x: any) => x.id === te.body.data.id));
    assert.equal((await H.post('/api/v1/timesheets/decide', t[ENG], { ids: [te.body.data.id], decision: 'approve' })).status, 403);
    assert.equal((await H.post('/api/v1/timesheets/decide', t[PM], { ids: [te.body.data.id], decision: 'approve' })).status, 200);
    assert.equal((await H.call('PATCH', `/api/v1/timesheets/${te.body.data.id}`, { token: t[ENG], body: { hours: 1 } })).status, 422, 'approved time is fixed');
    const p = (await H.get(`/api/v1/projects/${projectId}`, t[PM])).body.data;
    assert.equal(p.consumed_days, 0.75);
    assert.equal(p.pct_complete, 50);
  });

  test('closing needs the sign-off; then completion', async () => {
    assert.equal((await H.post(`/api/v1/projects/${projectId}/status`, t[PM], { status: 'InProgress' })).status, 200);
    assert.equal((await H.post(`/api/v1/projects/${projectId}/status`, t[PM], { status: 'Completed' })).status, 422);
    assert.equal((await H.post(`/api/v1/projects/${projectId}/signoff`, t[PM], { signoffDate: today, signedByName: 'Customer IT manager' })).status, 201);
    assert.equal((await H.post(`/api/v1/projects/${projectId}/status`, t[PM], { status: 'Completed' })).status, 200);
    const p = (await H.get(`/api/v1/projects/${projectId}`, t[PM])).body.data;
    assert.equal(p.status, 'Completed');
    assert.ok(p.signoff);
  });

  test('closing without sign-off: refused to the PM and SBU head, allowed to Chockas with a reason', async () => {
    const r = await H.post('/api/v1/projects', t[ADMIN], { customerPoId: poId, projectManagerId: m.employees[PM], startDate: today, endDate: days(10), agreedDays: 2 });
    const pid = r.body.data.id;
    assert.equal((await H.post(`/api/v1/projects/${pid}/status`, t[PM], { status: 'Completed', override: true, remarks: 'Customer will not sign' })).status, 403);
    assert.equal((await H.post(`/api/v1/projects/${pid}/status`, t[HEAD], { status: 'Completed', override: true, remarks: 'Customer will not sign' })).status, 403);
    assert.equal((await H.post(`/api/v1/projects/${pid}/status`, t[SALES_MGR], { status: 'Completed', override: true, remarks: 'short' })).status, 400,
      'a reason of substance is required');
    const ok = await H.post(`/api/v1/projects/${pid}/status`, t[SALES_MGR], { status: 'Completed', override: true,
      remarks: 'Customer accepted by email; SBU head consulted.' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const p = await H.sql1<{ status: string; closure_override_id: string | null }>(`SELECT status, closure_override_id FROM gw.projects WHERE id = $1`, [pid]);
    assert.equal(p!.status, 'Completed');
    assert.ok(p!.closure_override_id);
  });
});
