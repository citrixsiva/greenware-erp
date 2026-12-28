/**
 * Service desk (the Workora port): SLA clocks, ticket gates, record scope,
 * field masking on contracts and licences, append-only history, and the
 * knowledge base's publish rule.
 *
 * Every run makes its own contract with its own SLA override, so the results
 * never depend on what the standard matrix holds in a given database.
 */
import './env.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ticketSla } from '../modules/_service-shared.js';
import { derivePriority } from '../modules/tickets.js';
import * as H from './helpers.js';

const ENG = 'anand@greenware.ae';        // TECHNICAL, SBU2
const ENG_OTHER = 'thousif@greenware.ae'; // TECHNICAL, SBU1
const HEAD = 'fayaz@greenware.ae';       // SBU_HEAD, SBU2
const ADMIN = 'siva@greenware.ae';       // SUPER_ADMIN
const SALES_MGR = 'chockas@greenware.ae';
const PROC = 'bineesh@greenware.ae';
const PM_MKT = 'rock@greenware.ae';

const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const base = (o: Record<string, unknown> = {}) => ({
  reported_at: '2026-11-10T10:00:00Z', status: 'In Progress', sla_coverage: '24x7' as const,
  response_target_hours: 1, resolution_target_hours: 4, first_response_at: null, resolved_at: null,
  sla_paused_since: null, sla_paused_hours: 0, ...o,
});

after(() => H.closePool());

/* ═════════════════════════ 1. pure rules ═════════════════════════ */

describe('priority from impact and urgency', () => {
  test('site-wide and critical is P1; one user and low is P4', () => {
    assert.equal(derivePriority('Organization', 'Critical'), 'P1');
    assert.equal(derivePriority('Site', 'Critical'), 'P1');
    assert.equal(derivePriority('Department', 'High'), 'P2');
    assert.equal(derivePriority('Single user', 'Medium'), 'P3');
    assert.equal(derivePriority('Single user', 'Low'), 'P4');
  });
});

describe('SLA clocks (24x7, clock hours)', () => {
  const at = (iso: string) => new Date(iso);

  test('no reply after 2h against a 1h target is a response breach', async () => {
    const s = await ticketSla(base(), at('2026-11-10T12:00:00Z'));
    assert.equal(s.response.state, 'Breached');
    assert.equal(s.response.elapsedHours, 2);
    assert.equal(s.resolution.state, 'Within');
  });

  test('a reply stops the response clock and records whether it was met', async () => {
    const s = await ticketSla(base({ first_response_at: '2026-11-10T10:40:00Z' }), at('2026-11-10T15:00:00Z'));
    assert.equal(s.response.state, 'Stopped');
    assert.equal(s.response.met, true);
  });

  test('a pause freezes the resolution clock but never the response clock', async () => {
    const s = await ticketSla(base({ status: 'Pending Vendor', sla_paused_since: '2026-11-10T11:00:00Z' }), at('2026-11-10T20:00:00Z'));
    assert.equal(s.paused, true);
    assert.equal(s.resolution.state, 'Paused');
    assert.equal(s.resolution.elapsedHours, 1, 'frozen at the moment the pause began');
    assert.equal(s.resolution.dueAt, null);
    assert.equal(s.response.state, 'Breached', 'waiting on a vendor is no excuse for not answering the customer');
  });

  test('banked pause hours come off the resolution clock', async () => {
    // 10:00 → 15:00 is 5h, 1.5h of it pending customer: 3.5h against 4h is met.
    const s = await ticketSla(base({ status: 'Resolved', first_response_at: '2026-11-10T10:30:00Z',
      resolved_at: '2026-11-10T15:00:00Z', sla_paused_hours: 1.5 }), at('2026-11-11T00:00:00Z'));
    assert.equal(s.resolution.elapsedHours, 3.5);
    assert.equal(s.resolution.met, true);
  });

  test('past 80% of the target reads Approaching', async () => {
    const s = await ticketSla(base({ first_response_at: '2026-11-10T10:10:00Z' }), at('2026-11-10T13:20:00Z'));
    assert.equal(s.resolution.state, 'Approaching');
  });

  test('a cancelled ticket is never a breach', async () => {
    const s = await ticketSla(base({ status: 'Cancelled' }), at('2026-11-11T10:00:00Z'));
    assert.notEqual(s.response.state, 'Breached');
    assert.notEqual(s.resolution.state, 'Breached');
    assert.equal(s.resolution.met, null);
  });
});

describe('SLA clocks (8x5, Dubai working hours)', () => {
  test('Thu 16:00 to Sun 09:30 counts 11 working hours, so an 8h target is missed', async () => {
    const s = await ticketSla(base({ sla_coverage: '8x5', reported_at: '2026-11-05T12:00:00Z', response_target_hours: 8,
      resolution_target_hours: 8, first_response_at: '2026-11-05T12:30:00Z', resolved_at: '2026-11-08T05:30:00Z', status: 'Resolved' }));
    assert.ok(Math.abs(s.resolution.elapsedHours - 11) < 0.02, `got ${s.resolution.elapsedHours}`);
    assert.equal(s.resolution.met, false);
  });
});

/* ═════════════════════════ 2. through the API ═════════════════════════ */

describe('service desk end to end', () => {
  let m: H.Masters;
  const tok: Record<string, string> = {};
  let contract: any;
  let licence: any;
  let ticket: any;

  before(async () => {
    m = await H.masters();
    for (const e of [ENG, ENG_OTHER, HEAD, ADMIN, SALES_MGR, PROC, PM_MKT]) tok[e] = await H.login(e);
  });

  test('engineers find any customer through the service lookup, with identifying fields only', async () => {
    const name = (await H.sql1<{ name: string }>(`SELECT name FROM gw.customers WHERE id = $1`, [m.customerId]))!.name;
    const r = await H.get(`/api/v1/service/customers?q=${encodeURIComponent(name.slice(0, 6))}`, tok[ENG]);
    assert.equal(r.status, 200);
    const hit = r.body.data.find((c: any) => c.id === m.customerId);
    assert.ok(hit, 'the customer is findable even though TECHNICAL holds customers at own scope');
    assert.deepEqual(Object.keys(hit).sort(), ['customer_code', 'has_contract', 'id', 'industry', 'location', 'name']);
    assert.equal((await H.get(`/api/v1/service/customers?q=${encodeURIComponent(name.slice(0, 6))}`, tok[PM_MKT])).status, 403);
  });

  test('a contract with its own SLA; engineers never see its value', async () => {
    const r = await H.post('/api/v1/contracts', tok[SALES_MGR], {
      customerId: m.customerId, businessTypeId: m.businessTypes.AMC ?? null, sbuId: m.sbus.SBU2,
      title: `Test AMC ${H.STAMP}`, startDate: day(-30), endDate: day(40), renewalNoticeDays: 60, annualValue: 50000,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    contract = r.body.data;
    assert.equal(contract.status, 'Expiring', '40 days left inside a 60-day notice window');
    const asEng = await H.get(`/api/v1/contracts/${contract.id}`, tok[ENG]);
    assert.equal(asEng.status, 200);
    assert.ok(!('annual_value' in asEng.body.data), 'annual_value is a sell-price field');

    assert.equal((await H.post('/api/v1/sla/matrix', tok[HEAD], { contractId: contract.id, priority: 'P1', responseHours: 1, coverage: '24x7' })).status, 403);
    assert.equal((await H.post('/api/v1/sla/matrix', tok[ADMIN], { contractId: contract.id, priority: 'P1', responseHours: 4, resolutionHours: 2, coverage: '24x7' })).status, 400,
      'resolution shorter than response is refused');
    const o = await H.post('/api/v1/sla/matrix', tok[ADMIN], { contractId: contract.id, priority: 'P1', responseHours: 0.5, resolutionHours: 4, coverage: '24x7' });
    assert.ok([200, 201].includes(o.status), JSON.stringify(o.body));
  });

  test('a licence: procurement records the cost; engineers see the key but not the cost', async () => {
    const r = await H.post('/api/v1/licences', tok[PROC], {
      customerId: m.customerId, productName: `Test Suite ${H.STAMP}`, quantity: 10, startDate: day(-30), expiryDate: day(20),
      contractId: contract.id, cost: 12000, licenceKey: 'TEST-KEY-0001', sbuId: m.sbus.SBU2,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    licence = r.body.data;
    assert.equal(licence.status, 'Expiring');
    const asEng = (await H.get(`/api/v1/licences/${licence.id}`, tok[ENG])).body.data;
    assert.ok(!('cost' in asEng));
    assert.equal(asEng.licence_key, 'TEST-KEY-0001');
  });

  test('raising a P1 takes the contract targets; another SBU cannot raise or see it', async () => {
    const r = await H.post('/api/v1/tickets', tok[ENG], {
      customerId: m.customerId, sbuId: m.sbus.SBU2, contractId: contract.id, licenceId: licence.id,
      impact: 'Site', urgency: 'Critical', subject: `Test outage ${H.STAMP}`, description: 'Jobs failing.',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ticket = r.body.data;
    assert.equal(ticket.priority, 'P1');
    assert.equal(ticket.status, 'New');
    assert.equal(ticket.scope_type, 'In-scope');
    assert.equal(ticket.sla.response.targetHours, 0.5);
    assert.equal(ticket.sla.resolution.targetHours, 4);
    assert.equal(ticket.sla.coverage, '24x7');

    assert.equal((await H.post('/api/v1/tickets', tok[ENG], { customerId: m.customerId, sbuId: m.sbus.SBU1, subject: 'x', description: 'y' })).status, 403);
    assert.equal((await H.get(`/api/v1/tickets/${ticket.id}`, tok[ENG_OTHER])).status, 404);
    assert.equal((await H.get(`/api/v1/tickets/${ticket.id}`, tok[PROC])).status, 403, 'procurement holds no ticket permission');
  });

  test('status gates: vendor case number, resolution and code, closure code, cancel rights', async () => {
    const st = (who: string, body: unknown) => H.post(`/api/v1/tickets/${ticket.id}/status`, tok[who], body);
    assert.equal((await st(ENG, { status: 'Pending Vendor' })).status, 400);
    let r = await st(ENG, { status: 'Pending Vendor', vendorCaseRef: 'CASE-1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.sla.paused, true);
    assert.ok(r.body.data.first_response_at === null, 'a pause is not a response to the customer');

    r = await st(ENG, { status: 'In Progress' });
    assert.equal(r.body.data.primary_engineer_id, m.employees[ENG], 'starting an unowned ticket assigns it to you');
    assert.ok(r.body.data.first_response_at, 'starting work counts as the first response');

    assert.equal((await st(ENG, { status: 'Resolved' })).status, 400);
    assert.equal((await st(ENG, { status: 'Resolved', resolution: 'Fixed it' })).status, 400, 'a resolution code is required');
    r = await st(ENG, { status: 'Resolved', resolution: 'Re-created the service account.', resolutionCode: 'Configuration change' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.sla.resolution.state, 'Stopped');

    assert.equal((await st(ENG, { status: 'Closed' })).status, 400);
    assert.equal((await st(ENG, { status: 'Closed', closureCode: 'Customer approved' })).status, 200);
    assert.equal((await st(ENG, { status: 'In Progress' })).status, 422, 'a closed ticket only reopens');
    assert.equal((await st(ENG, { status: 'Cancelled', remarks: 'dup' })).status, 403);
    assert.equal((await st(ENG, { status: 'Reopened' })).status, 400, 'reopening needs a reason');
    r = await st(ENG, { status: 'Reopened', remarks: 'Failed again' });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.resolved_at, null);
    assert.ok(r.body.data.history.length >= 6);
  });

  test('time is never edited, only reversed, and comments and history are append-only', async () => {
    let r = await H.post(`/api/v1/tickets/${ticket.id}/worklogs`, tok[ENG], { workDate: day(0), durationHours: 1.5, workType: 'Support', description: 'Remote session' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const wl = r.body.data.worklogs.find((w: any) => w.description === 'Remote session');
    r = await H.post(`/api/v1/ticket-worklogs/${wl.id}/reverse`, tok[ENG], { reason: 'Logged on the wrong ticket' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.hours.total, 0, 'the reversal nets the entry to zero');
    assert.equal((await H.post(`/api/v1/ticket-worklogs/${wl.id}/reverse`, tok[ENG], { reason: 'again' })).status, 422);

    await H.post(`/api/v1/tickets/${ticket.id}/comments`, tok[ENG], { body: 'Internal check', isInternal: true });
    // The app's database role cannot rewrite what was said, logged, or when a status changed.
    if (await H.sql1(`SELECT 1 FROM pg_roles WHERE rolname = 'gw_app'`)) {
      for (const tbl of ['ticket_comments', 'ticket_status_history', 'ticket_worklogs']) {
        const err = await H.sqlError(`SET LOCAL ROLE gw_app; UPDATE gw.${tbl} SET ticket_id = ticket_id WHERE false`);
        assert.ok(err && /permission denied for (table|relation)/.test(err.message), `${tbl} must refuse UPDATE to gw_app: ${err?.message}`);
      }
    }
  });

  test('the queue: summary, views, and engineers seeing their own', async () => {
    const s = await H.get('/api/v1/tickets/summary', tok[HEAD]);
    assert.equal(s.status, 200);
    assert.ok(s.body.data.open >= 1);
    for (const v of ['open', 'mine', 'unassigned', 'breaching', 'all']) {
      assert.equal((await H.get(`/api/v1/tickets?view=${v}`, tok[ENG])).status, 200, v);
    }
    const mine = (await H.get('/api/v1/tickets?view=mine', tok[ENG])).body.data;
    assert.ok(mine.some((t: any) => t.id === ticket.id));
    assert.equal((await H.get('/api/v1/tickets', tok[PM_MKT])).status, 200, 'PM reads own tickets only');
  });

  test('knowledge: engineers draft, heads publish, readers keep the published text while a revision is reviewed', async () => {
    let r = await H.post('/api/v1/kb', tok[ENG], { title: `Fix ${H.STAMP}`, body: 'Original steps', category: 'Troubleshooting Guide', tags: ['test'], ticketId: ticket.id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const a = r.body.data;
    assert.equal((await H.post(`/api/v1/kb/${a.id}/publish`, tok[ENG])).status, 403);
    assert.equal((await H.get(`/api/v1/kb/${a.id}`, tok[SALES_MGR])).status, 404, 'drafts are hidden from readers');
    assert.equal((await H.post(`/api/v1/kb/${a.id}/publish`, tok[HEAD])).status, 200);

    const cur = (await H.get(`/api/v1/kb/${a.id}`, tok[ENG])).body.data;
    r = await H.patch(`/api/v1/kb/${a.id}`, tok[ENG], { body: 'Revised steps', rowVersion: cur.row_version });
    assert.equal(r.body.data.status, 'In Review', 'changing published text needs review again');
    const asReader = await H.get(`/api/v1/kb/${a.id}`, tok[SALES_MGR]);
    assert.equal(asReader.status, 200);
    assert.equal(asReader.body.data.body, 'Original steps');

    const list = await H.get('/api/v1/kb', tok[SALES_MGR]);
    assert.equal(list.status, 200, 'listing without a search term works');
    assert.ok(list.body.data.some((x: any) => x.id === a.id));
    const found = await H.get(`/api/v1/kb?q=${encodeURIComponent(H.STAMP)}`, tok[ENG]);
    assert.ok(found.body.data.some((x: any) => x.id === a.id));
  });

  test('renewal keeps the old record and carries the SLA override', async () => {
    const r = await H.post(`/api/v1/contracts/${contract.id}/renew`, tok[SALES_MGR], { endDate: day(400) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const old = (await H.get(`/api/v1/contracts/${contract.id}`, tok[ADMIN])).body.data;
    assert.equal(old.status, 'Renewed');
    const fresh = (await H.get(`/api/v1/contracts/${r.body.data.id}`, tok[ADMIN])).body.data;
    assert.ok(fresh.slaOverrides.some((s: any) => s.priority === 'P1' && Number(s.response_hours) === 0.5));
    assert.equal(fresh.status, 'Upcoming', 'an early renewal starts when the old one ends');

    // Coverage follows the dates: the renewed contract still covers today, the new one does not yet.
    const raise = (contractId: string) => H.post('/api/v1/tickets', tok[ENG], {
      customerId: m.customerId, sbuId: m.sbus.SBU2, contractId, subject: `Cover check ${H.STAMP}`, description: 'x' });
    assert.equal((await raise(fresh.id)).status, 422, 'a contract that has not started gives no SLA');
    assert.equal((await raise(contract.id)).status, 201, 'the renewed contract covers until its own end date');
    const ent = (await H.get(`/api/v1/customers/${m.customerId}/service-entitlement`, tok[ENG])).body.data;
    assert.equal(ent.contracts.find((c: any) => c.id === contract.id).in_force, true);
    assert.equal(ent.contracts.find((c: any) => c.id === fresh.id).in_force, false);
    const l = await H.post(`/api/v1/licences/${licence.id}/renew`, tok[PROC], { expiryDate: day(380) });
    assert.equal(l.status, 201);
    assert.equal((await H.get(`/api/v1/licences/${licence.id}`, tok[PROC])).body.data.status, 'Renewed');
  });
});
