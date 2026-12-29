import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../components/Toast';
import { Field, Notice, PageHead, Panel } from '../components/ui';

const MIN = 12;

/** Mirrors the server's rules so people see the problem before they press the button. The server still decides. */
function localProblem(pw: string, email: string, name: string): string | null {
  if (!pw) return null;
  if (pw.length < MIN) return `${MIN - pw.length} more character${MIN - pw.length === 1 ? '' : 's'} needed.`;
  const low = pw.toLowerCase();
  if (low.includes('greenware') || low.includes('sourceit')) return 'Do not build it from the company name.';
  const local = email.split('@')[0].toLowerCase();
  if (local.length >= 4 && low.includes(local)) return 'Do not put your email name in it.';
  if (name.toLowerCase().split(/\s+/).some((p) => p.length >= 4 && low.includes(p))) return 'Do not put your own name in it.';
  return null;
}

function Form({ forced, onDone }: { forced: boolean; onDone: () => void }) {
  const { user, changePassword } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;

  const problem = localProblem(next, user.email, user.displayName);
  const mismatch = !!again && again !== next;
  const sameAsOld = !!next && next === current;
  const ready = !!current && next.length >= MIN && !problem && again === next && !sameAsOld;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={submit} noValidate>
      {error ? <div className="notice notice--crit" role="alert"><span className="prewrap">{error}</span></div> : null}
      <Field label={forced ? 'Password you signed in with' : 'Current password'} required>
        {(p) => <input {...p} className="input" type={show ? 'text' : 'password'} autoComplete="current-password" autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} />}
      </Field>
      <Field label="New password" required hint={`At least ${MIN} characters. A short sentence works well: “tea at four on the balcony”.`} error={problem ?? (sameAsOld ? 'Choose something different from the current one.' : null)}>
        {(p) => <input {...p} className="input" type={show ? 'text' : 'password'} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
      </Field>
      <Field label="New password again" required error={mismatch ? 'The two do not match.' : null}>
        {(p) => <input {...p} className="input" type={show ? 'text' : 'password'} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />}
      </Field>
      <label><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show passwords</label>
      <button type="submit" className="btn btn--primary" disabled={!ready || busy}>{busy ? 'Saving…' : 'Change password'}</button>
      <p className="sub">Changing it signs you out everywhere else.</p>
    </form>
  );
}

/** Shown instead of the app until a seeded or temporary password is replaced. */
export function ForcedPasswordChange() {
  const { user, logout } = useAuth();
  return (
    <div className="login">
      <div className="login__card">
        <div className="login__brand">
          <div className="rail__logo" aria-hidden="true">G</div>
          <div>
            <h1>Choose your own password</h1>
            <p>{user?.email}</p>
          </div>
        </div>
        <Notice tone="info">The password you signed in with was shared or temporary. Set one only you know before you continue.</Notice>
        <Form forced onDone={() => undefined} />
        <button type="button" className="btn btn--ghost" onClick={logout}>Sign out instead</button>
      </div>
    </div>
  );
}

export default function ChangePassword() {
  const toast = useToast();
  const navigate = useNavigate();
  return (
    <>
      <PageHead title="Change password" sub="For your Greenware ERP sign-in." />
      <div style={{ maxWidth: 520 }}>
        <Panel>
          <Form forced={false} onDone={() => { toast.push('ok', 'Password changed. Other sessions have been signed out.'); navigate('/'); }} />
        </Panel>
      </div>
    </>
  );
}
