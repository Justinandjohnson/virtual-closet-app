'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';

/** Read the server's own explanation verbatim; it is the only thing that says
 * what is actually wrong (a bad address, a wrong code, a send failure). */
async function serverError(res: Response): Promise<string> {
  const fallback = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
    if (typeof body.message === 'string' && body.message) return body.message;
    return fallback;
  } catch {
    return fallback;
  }
}

export default function LoginForm() {
  const router = useRouter();
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const requestCode = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) {
        setError(await serverError(res));
        return;
      }
      setStep('code');
      setInfo(`We emailed a 6-digit code to ${email.trim()}. It expires in 10 minutes.`);
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const verify = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code }),
      });
      if (!res.ok) {
        setError(await serverError(res));
        return;
      }
      router.push('/');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 380,
          background: 'var(--card)',
          border: '1px solid var(--border)',
          borderRadius: 14,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div>
          <div className="brand">Virtual Closet</div>
          <p className="hero-sub" style={{ margin: '4px 0 0' }}>
            {step === 'email' ? 'Sign in with your email.' : 'Enter the code we emailed you.'}
          </p>
        </div>

        <form onSubmit={step === 'email' ? requestCode : verify} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {step === 'email' ? (
            <div className="ai-row">
              <span className="ai-label">Email</span>
              <input
                type="email"
                name="email"
                autoComplete="email"
                autoFocus
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>
          ) : (
            <div className="ai-row">
              <span className="ai-label">6-digit code</span>
              <input
                type="text"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
              />
            </div>
          )}

          {error && (
            <p className="error" style={{ margin: 0, fontSize: '0.8rem' }}>
              {error}
            </p>
          )}
          {!error && info && (
            <p className="ok" style={{ margin: 0, fontSize: '0.8rem' }}>
              {info}
            </p>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className="pill primary" type="submit" disabled={busy}>
              {busy ? 'Working…' : step === 'email' ? 'Email me a code' : 'Verify'}
            </button>
            {step === 'code' && (
              <button className="link" type="button" onClick={() => void requestCode()} disabled={busy}>
                Resend code
              </button>
            )}
          </div>
        </form>

        {step === 'code' && (
          <button
            className="link"
            type="button"
            style={{ alignSelf: 'flex-start' }}
            disabled={busy}
            onClick={() => {
              setStep('email');
              setCode('');
              setError(null);
              setInfo(null);
            }}
          >
            Use a different email
          </button>
        )}
      </div>
    </main>
  );
}
