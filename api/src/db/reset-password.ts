/**
 * Break-glass password reset, for when nobody who could do it in the app can
 * sign in — above all the only Super Administrator, whom the app deliberately
 * will not let anyone else reset.
 *
 *   node dist/db/reset-password.js siva@greenware.ae          (production console, cwd /app/api)
 *   npm -w api run reset-password -- siva@greenware.ae         (development)
 *
 * Prints a temporary password once. It ends every session the account holds
 * and must be changed at the next sign-in. The reset is written to the audit
 * log with no actor, which is how a console reset reads in the trail.
 *
 * Whoever can run this already holds the database credentials, so it grants
 * nothing they could not do by hand — it only does it correctly.
 */
import { pool, tx } from '../core/db.js';
import { issueTemporaryPassword } from '../core/auth.js';

async function main() {
  const email = (process.argv[2] ?? '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    console.error('usage: node dist/db/reset-password.js <email>');
    process.exitCode = 2;
    return;
  }
  const pw = await tx({}, async (c) => {
    const u = (await c.query(
      `SELECT id, is_active FROM gw.users WHERE lower(email) = $1 AND deleted_at IS NULL FOR UPDATE`, [email])).rows[0];
    if (!u) throw new Error(`No account for ${email}.`);
    if (!u.is_active) {
      // Reactivating is a separate decision; say so rather than doing it silently.
      throw new Error(`${email} is deactivated. Reactivate it first (UPDATE gw.users SET is_active = true ...), then run this again.`);
    }
    return issueTemporaryPassword(c, null, u.id as string);
  });
  console.log(`Temporary password for ${email}:\n\n    ${pw}\n`);
  console.log('Sign in with it; you will be asked to choose a new password straight away.');
  console.log('Every other session on this account has been signed out.');
}

main()
  .catch((e) => { console.error(`reset-password: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; })
  .finally(() => pool.end());
