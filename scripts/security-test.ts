import { test } from 'node:test';
import assert from 'node:assert/strict';

// Pure access-control contract. `src/app/api/_lib/access-edge.ts` is the half of
// the gate that runs in the edge middleware: no node builtins, no database, no
// server. The DB-backed spend cap lives in `access.ts` and is deliberately not
// imported here — it needs a live schema, and this suite must stay offline.
import {
  ACCESS_COOKIE,
  ACCESS_HEADER,
  accessCode,
  accessCookieHeader,
  codeMatches,
  evaluateAccess,
  isLoopbackHost,
  readCookie,
  type AccessProbe,
} from '../src/app/api/_lib/access-edge';

const CODE = 'correct-horse-battery-staple-9f3a';
const ACCESS_CODE_ENV = 'VC_ACCESS_CODE';

function probe(overrides: Partial<AccessProbe> = {}): AccessProbe {
  return {
    host: '127.0.0.1:3000',
    cookieHeader: null,
    headerCode: null,
    queryCode: null,
    ...overrides,
  };
}

function withCode<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env[ACCESS_CODE_ENV];
  if (value === undefined) delete process.env[ACCESS_CODE_ENV];
  else process.env[ACCESS_CODE_ENV] = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env[ACCESS_CODE_ENV];
    else process.env[ACCESS_CODE_ENV] = prev;
  });
}

test('loopback hosts are recognised and nothing else is', () => {
  for (const host of ['localhost', 'localhost:3000', 'LOCALHOST:8080', 'app.localhost:3000', '127.0.0.1', '127.0.0.1:3000', '127.4.5.6', '[::1]', '[::1]:3000', '::1']) {
    assert.equal(isLoopbackHost(host), true, `${host} should be loopback`);
  }
  for (const host of ['example.com', 'example.com:3000', '192.168.1.10:3000', '10.0.0.5', '127.0.0.1.evil.com', 'localhost.evil.com', '', null]) {
    assert.equal(isLoopbackHost(host), false, `${String(host)} should not be loopback`);
  }
});

test('the code comparison is exact and rejects empty values', async () => {
  assert.equal(await codeMatches(CODE, CODE), true);
  assert.equal(await codeMatches('almost-right', CODE), false);
  assert.equal(await codeMatches(`${CODE} `, CODE), false, 'trailing whitespace must not match');
  assert.equal(await codeMatches(CODE.toUpperCase(), CODE), false, 'comparison is case-sensitive');
  assert.equal(await codeMatches('', CODE), false, 'an empty candidate never matches');
  assert.equal(await codeMatches(CODE, ''), false, 'an empty expected value never matches');
});

test('with no code configured, only loopback Host is served', async () => {
  await withCode(undefined, async () => {
    assert.equal(accessCode(), '', 'unset must read as empty');
    assert.deepEqual(await evaluateAccess(probe()), { action: 'allow' });
    assert.deepEqual(await evaluateAccess(probe({ host: 'localhost:3000' })), { action: 'allow' });

    const denied = await evaluateAccess(probe({ host: '192.168.1.20:3000' }));
    assert.equal(denied.action, 'deny');
    if (denied.action === 'deny') {
      assert.equal(denied.status, 403, 'a non-loopback host without a code is 403, not 401');
      assert.match(denied.message, /VC_ACCESS_CODE/, 'the refusal must name the variable to set');
    }
  });
});

test('a configured code turns ?code= into a login and rejects a wrong one', async () => {
  await withCode(CODE, async () => {
    assert.deepEqual(await evaluateAccess(probe({ queryCode: CODE })), { action: 'login', code: CODE });

    const wrong = await evaluateAccess(probe({ queryCode: 'nope' }));
    assert.equal(wrong.action, 'deny');
    if (wrong.action === 'deny') assert.equal(wrong.status, 401, 'a wrong code is a hard 401');

    // Empty query value is still an attempt, not a silent pass.
    const empty = await evaluateAccess(probe({ queryCode: '' }));
    assert.equal(empty.action, 'deny');
  });
});

test('a configured code admits the cookie and the header, and nothing else', async () => {
  await withCode(CODE, async () => {
    const cookie = `${ACCESS_COOKIE}=${encodeURIComponent(CODE)}`;
    assert.deepEqual(await evaluateAccess(probe({ cookieHeader: cookie })), { action: 'allow' });
    assert.deepEqual(await evaluateAccess(probe({ headerCode: CODE })), { action: 'allow' });

    // A code with characters that need escaping survives the cookie round trip.
    const awkward = 'a b;c%d';
    await withCode(awkward, async () => {
      const encoded = `${ACCESS_COOKIE}=${encodeURIComponent(awkward)}`;
      assert.deepEqual(
        await evaluateAccess(probe({ cookieHeader: encoded })),
        { action: 'allow' },
        'an encoded cookie value must decode back to the code'
      );
      assert.deepEqual(await evaluateAccess(probe({ headerCode: awkward })), { action: 'allow' });
    });

    // The loopback exemption is gone once a code exists: remote hosts need it too.
    const remoteNoCode = await evaluateAccess(probe({ host: '192.168.1.20:3000' }));
    assert.equal(remoteNoCode.action, 'deny');
    if (remoteNoCode.action === 'deny') assert.equal(remoteNoCode.status, 401);

    assert.deepEqual(
      await evaluateAccess(probe({ host: '192.168.1.20:3000', headerCode: CODE })),
      { action: 'allow' },
      'a remote host with the right code is allowed'
    );

    const noCredentials = await evaluateAccess(probe({ host: 'example.com' }));
    assert.equal(noCredentials.action, 'deny');
    if (noCredentials.action === 'deny') {
      assert.equal(noCredentials.status, 401);
      assert.match(noCredentials.message, /x-vc-access/, 'the message must name the header API clients use');
    }
  });
});

test('the access cookie is HttpOnly, scoped, bounded and conditional on TLS', () => {
  const plain = accessCookieHeader(CODE, false);
  assert.match(plain, new RegExp(`^${ACCESS_COOKIE}=${encodeURIComponent(CODE)};`));
  assert.match(plain, /; Path=\//);
  assert.match(plain, /; HttpOnly/);
  assert.match(plain, /; SameSite=Lax/);
  assert.match(plain, /; Max-Age=2592000/);
  assert.doesNotMatch(plain, /; Secure/, 'Secure must not be set for a plain-HTTP request');

  assert.match(accessCookieHeader(CODE, true), /; Secure$/);
});

test('cookie parsing tolerates other cookies and rejects a missing value', () => {
  assert.equal(readCookie(`theme=dark; ${ACCESS_COOKIE}=abc; other=1`), 'abc');
  assert.equal(readCookie(`${ACCESS_COOKIE}=`), null, 'an empty cookie value is no credential');
  assert.equal(readCookie('theme=dark'), null);
  assert.equal(readCookie(null), null);
  assert.equal(readCookie(''), null);
  // A cookie whose name merely ends with the real one must not be picked up.
  assert.equal(readCookie(`not${ACCESS_COOKIE}=abc`), null);
});

test('the header name is the documented one', () => {
  assert.equal(ACCESS_HEADER, 'x-vc-access');
  assert.equal(ACCESS_COOKIE, 'vc_access');
});
