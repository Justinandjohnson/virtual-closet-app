import { NextResponse } from 'next/server';

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Provider errors routinely embed the upstream JSON body (and could one day
// echo the request, including its key). Keep credentials out of anything we
// log or persist.
export function redactSecrets(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(/("?(?:api[_-]?key|authorization|access[_-]?token)"?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1***');
}

export interface ProviderFailure {
  status: number;
  body: { error: string; code: string };
}

// Map a provider/config exception to a stable status code and a machine
// readable message. The upstream body is never forwarded to the client.
export function providerFailure(err: unknown): ProviderFailure {
  const msg = errText(err);
  if (/is not set|not configured|unknown provider|api[_-]?key.*missing/i.test(msg)) {
    return {
      status: 503,
      body: {
        error: 'AI features are not configured: add OPENROUTER_API_KEY to .env.local, then restart the app',
        code: 'provider_unconfigured',
      },
    };
  }
  if (/abort|timed?\s*out|timeout/i.test(msg)) {
    return {
      status: 504,
      body: { error: 'the AI provider timed out; try again', code: 'provider_timeout' },
    };
  }
  return {
    status: 502,
    body: { error: 'the AI provider returned an error; try again', code: 'provider_error' },
  };
}

export function blockedUrlResponse(): NextResponse {
  return NextResponse.json(
    { error: 'that URL is not allowed', code: 'url_not_allowed' },
    { status: 400 }
  );
}
