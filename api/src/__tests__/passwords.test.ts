/**
 * Passwords: the first-sign-in change, changing your own, admin temporary
 * passwords, and sessions ending when a password changes.
 *
 * Runs on its own fixed accounts so no other suite's cached token is
 * invalidated by a password change here.
 */
import './env.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers.js';
import { passwordProblem } from '../core/auth.js';

const USER = 'pw-test-user@greenware.ae';
const ADMIN = 'pw-test-admin@greenware.ae';
const NEW_PW = 'correct horse battery staple';

let userId: string;
const rawLogin = (email: string, password: string) => H.call('POST', '/api/v1/auth/login', { body: { email, password } });
const cred = async () => (await H.sql1<{ value: any }>(`SELECT value FROM gw.settings WHERE key = $1`, [`auth.local.${userId}`]))!.value;

before(async () => {
  userId = await H.ensureRoleUser('SALES', USER, 'Pat Tester');
  await H.ensureRoleUser('ADMIN', ADMIN, 'Ada Admin');
  // Start every run from a seeded-style credential: the shared password, flagged.
  await H.sql(`UPDATE gw.settings SET value = value || '{"mustChange": true, "v": 0}'::jsonb - 'changedAt' WHERE key = $1`,
    [`auth.local.${userId}`]);
});
after(() => H.closePool());

describe('password rules', () => {
  const who = { email: 'pat.tester@greenware.ae', displayName: 'Pat Tester' };
  test('length, not the old one, not the company or own name', () => {
    assert.match(passwordProblem('short1!', who)!, /at least 12/);
    assert.match(passwordProblem('Greenware#2026-again', who)!, /company name/);
    assert.match(passwordProblem('my name is tester ok', who)!, /own name/);
    assert.match(passwordProblem('pat.tester rocks hard', who)!, /email name/);
    assert.match(passwordProblem('same same same 1', who, 'same same same 1')!, /different/);
    assert.match(passwordProblem('aaaaaaaaaaaaaa', who)!, /too easy/);
    assert.equal(passwordProblem(NEW_PW, who), null);
  });
});

describe('first sign-in', () => {
  let token: string;

  test('signing in reports that a change is required', async () => {
    const r = await rawLogin(USER, H.PASSWORD);
    assert.equal(r.status, 200);
    assert.equal(r.body.user.mustChangePassword, true);
    token = r.body.token;
  });

  test('until it is changed, only /auth/me and change-password answer', async () => {
    assert.equal((await H.get('/api/v1/auth/me', token)).status, 200);
    const blocked = await H.get('/api/v1/enquiries', token);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error?.code ?? blocked.body.code, 'password_change_required');
  });

  test('the current password is required, and weak new ones are refused', async () => {
    const wrong = await H.post('/api/v1/auth/change-password', token, { currentPassword: 'nope', newPassword: NEW_PW });
    assert.equal(wrong.status, 400);
    const weak = await H.post('/api/v1/auth/change-password', token, { currentPassword: H.PASSWORD, newPassword: 'Greenware2027!!' });
    assert.equal(weak.status, 400);
    assert.match(JSON.stringify(weak.body), /company name/);
  });

  test('changing it unlocks the account, issues a new token and kills the old one', async () => {
    const r = await H.post('/api/v1/auth/change-password', token, { currentPassword: H.PASSWORD, newPassword: NEW_PW });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.mustChangePassword, false);
    const fresh = r.body.token as string;
    assert.equal((await H.get('/api/v1/enquiries', fresh)).status, 200);
    assert.equal((await H.get('/api/v1/auth/me', token)).status, 401, 'the token from before the change is dead');

    const c = await cred();
    assert.equal(c.mustChange, false);
    assert.equal(c.v, 1);
    assert.ok(c.changedAt);
    assert.equal((await rawLogin(USER, H.PASSWORD)).status, 401, 'the shared password no longer works');
    assert.equal((await rawLogin(USER, NEW_PW)).status, 200);
  });

  test('the change is audited and the hash never leaves the server', async () => {
    const a = await H.sql1(`SELECT 1 FROM gw.audit_log WHERE entity_id = $1 AND action = 'password_changed'`, [userId]);
    assert.ok(a);
    const admin = await H.login(ADMIN);
    const list = await H.get(`/api/v1/admin/users?q=${encodeURIComponent('pw-test-user')}`, admin);
    const row = list.body.data.find((u: any) => u.id === userId);
    assert.equal(row.has_password, true);
    assert.equal(row.must_change_password, false);
    assert.ok(!JSON.stringify(list.body).includes('argon2'), 'no hash in the admin list');
  });
});

describe('admin temporary password', () => {
  test('issues a one-time password, ends their sessions and forces a change', async () => {
    const before = (await rawLogin(USER, NEW_PW)).body.token as string;
    const admin = await H.login(ADMIN);
    const r = await H.post(`/api/v1/admin/users/${userId}/temporary-password`, admin, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const temp = r.body.data.temporaryPassword as string;
    assert.match(temp, /^[A-Za-z2-9]{4}(-[A-Za-z2-9]{4}){3}$/);

    assert.equal((await H.get('/api/v1/auth/me', before)).status, 401, 'their open session ends');
    assert.equal((await rawLogin(USER, NEW_PW)).status, 401, 'the old password stops working');
    const l = await rawLogin(USER, temp);
    assert.equal(l.status, 200);
    assert.equal(l.body.user.mustChangePassword, true);
    assert.ok(await H.sql1(`SELECT 1 FROM gw.audit_log WHERE entity_id = $1 AND action = 'password_reset'`, [userId]));
  });

  test('admins cannot reset their own, and non-admins cannot reset anyone', async () => {
    const admin = await H.login(ADMIN);
    const adminId = (await H.sql1<{ id: string }>(`SELECT id FROM gw.users WHERE email = $1`, [ADMIN]))!.id;
    assert.equal((await H.post(`/api/v1/admin/users/${adminId}/temporary-password`, admin, {})).status, 400);
    const sales = await H.login('naveen@greenware.ae');
    assert.equal((await H.post(`/api/v1/admin/users/${userId}/temporary-password`, sales, {})).status, 403);
  });

  test('an ADMIN cannot reset a Super Administrator', async () => {
    const admin = await H.login(ADMIN);
    const siva = (await H.sql1<{ id: string }>(`SELECT id FROM gw.users WHERE email = 'siva@greenware.ae'`))!.id;
    assert.equal((await H.post(`/api/v1/admin/users/${siva}/temporary-password`, admin, {})).status, 403);
  });
});
