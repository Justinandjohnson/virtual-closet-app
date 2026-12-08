/**
 * Transactional mail for login codes. Resend is the only transport: if its key
 * is absent, signup fails loudly rather than pretending to send.
 */
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export async function sendLoginCode(email: string, code: string): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!key || !from) {
    throw new Error('Email is not configured: set RESEND_API_KEY and MAIL_FROM.');
  }

  const res = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: email,
      subject: `${code} is your Virtual Closet code`,
      text: `Your sign-in code is ${code}. It expires in 10 minutes.\n\nIf you did not ask to sign in, ignore this message.`,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Could not send the sign-in email (${res.status}). ${body.slice(0, 200)}`);
  }
}
