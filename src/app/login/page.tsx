import { hostedMode } from '@/lib/accounts';
import LoginForm from './LoginForm';

export const dynamic = 'force-dynamic';

/**
 * The sign-in route exists only in hosted mode. `hostedMode()` reads the
 * server-only PUBLIC_URL env var (and @/lib/accounts pulls in node:crypto and
 * better-sqlite3), so this check has to run on the server — the interactive
 * form below is the client component that talks to /api/auth/*.
 */
export default function LoginPage() {
  if (!hostedMode()) {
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
            gap: 12,
          }}
        >
          <div className="brand">Virtual Closet</div>
          <p className="hero-sub" style={{ margin: 0 }}>
            This build runs locally — no sign-in needed.
          </p>
          <a className="pill primary" href="/" style={{ alignSelf: 'flex-start', textDecoration: 'none' }}>
            Open the app
          </a>
        </div>
      </main>
    );
  }

  return <LoginForm />;
}
