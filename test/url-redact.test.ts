import { describe, expect, test } from 'bun:test';
import { redactPgUrl, redactDeep, redactUrlsInText, stripUrlSecrets } from '../src/core/url-redact.ts';

describe('redactPgUrl', () => {
  test('strips userinfo from postgresql:// URL', () => {
    expect(redactPgUrl('postgresql://user:pass@host:5432/db')).toBe(
      'postgresql://***@host:5432/db'
    );
  });

  test('strips userinfo from postgres:// URL', () => {
    expect(redactPgUrl('postgres://user:pass@host:5432/db')).toBe(
      'postgres://***@host:5432/db'
    );
  });

  test('preserves URL without userinfo', () => {
    expect(redactPgUrl('postgresql://host:5432/db')).toBe(
      'postgresql://host:5432/db'
    );
  });

  test('preserves query string', () => {
    expect(redactPgUrl('postgresql://u:p@host:5432/db?prepare=false')).toBe(
      'postgresql://***@host:5432/db?prepare=false'
    );
  });

  test('handles user-only (no password)', () => {
    expect(redactPgUrl('postgresql://user@host:5432/db')).toBe(
      'postgresql://***@host:5432/db'
    );
  });

  test('handles Supabase pooler shape', () => {
    expect(
      redactPgUrl('postgresql://postgres.abc:secret@aws-0-us-east-1.pooler.supabase.com:6543/postgres')
    ).toBe('postgresql://***@aws-0-us-east-1.pooler.supabase.com:6543/postgres');
  });

  test('a raw @ inside the password is redacted whole, not leaked after ***@', () => {
    const url = ['postgresql://alice:p', 'ssw', 'rd', 'db.example.com:5432/x'].join('@');
    const out = redactPgUrl(url);
    expect(out).toBe('postgresql://***@db.example.com:5432/x');
    expect(out).not.toContain('ssw');
  });

  test('redaction keeps the host the driver connects to when the password holds a raw @', () => {
    const url = ['postgres://alice:a', 'b', 'c', 'db.example.com:6543/postgres?prepare=false'].join('@');
    const out = redactPgUrl(url);
    expect(new URL(out).hostname).toBe(new URL(url).hostname);
    expect(out).toBe('postgres://***@db.example.com:6543/postgres?prepare=false');
  });

  test('an @ inside the query string is not mistaken for userinfo', () => {
    expect(redactPgUrl('postgresql://host:5432/db?application_name=a@b')).toBe('<redacted-url>');
    expect(redactPgUrl(['postgresql://u:p', 'host:5432/db?application_name=a', 'b'].join('@'))).toBe('<redacted-url>');
    expect(redactPgUrl('postgresql://u:p@host:5432/db?application_name=a%40b')).toBe('postgresql://***@host:5432/db?application_name=***');
  });

  test('returns sentinel for non-string input', () => {
    expect(redactPgUrl(undefined)).toBe('<redacted-url>');
    expect(redactPgUrl(null)).toBe('<redacted-url>');
    expect(redactPgUrl(123)).toBe('<redacted-url>');
  });

  test('returns sentinel for malformed URL', () => {
    expect(redactPgUrl('not a url')).toBe('<redacted-url>');
  });
});

describe('redactPgUrl for display', () => {
  // Assembled at runtime so no credential-shaped URL sits in the source.
  const url = (userinfo: string, rest: string) => `postgres://${userinfo}@${rest}`;
  const PW = 'hidden-pw', HOST = 'db.example.com:5432/app';
  test.each([
    ['a slash', url(`user-example:abc/${PW}`, HOST), '<redacted-url>'],
    ['a slash after digits', url(`user-example:12/${PW}`, HOST), '<redacted-url>'],
    ['a hash', url(`user-example:abc#${PW}`, `${HOST}?sslmode=require`), '<redacted-url>'],
    ['a slash and a hash', url(`user-example:a/b#${PW}`, HOST), '<redacted-url>'],
    ['an @ and then a slash', url(`user-example:abc@x/${PW}`, HOST), '<redacted-url>'],
    ['a question mark', url(`user-example:abc?${PW}`, HOST), '<redacted-url>'],
    ['a question mark after digits', url(`user-example:12?${PW}`, HOST), '<redacted-url>'],
    ['a question mark that reads as a parameter', url(`user-example:12?a=${PW}`, HOST), '<redacted-url>'],
    ['an @ and then a question mark', url(`user-example:abc@x?${PW}`, HOST), '<redacted-url>'],
    ['a harmless parameter name', url(`user-example:12?sslmode=${PW}`, HOST), '<redacted-url>'],
    ['no host at all', `postgres://user-example:abc/${PW}`, '<redacted-url>'],
    ['no host and a question mark', `postgres://user-example:abc?${PW}`, '<redacted-url>'],
    ['the query', `postgres://${HOST}?password=${PW}&sslmode=require`, `postgres://${HOST}?password=***&sslmode=require`],
    ['the query, with userinfo', url('user-example', `${HOST}?sslpassword=${PW}`), `postgres://***@${HOST}?sslpassword=***`],
    ['the query, holding an @', `postgres://${HOST}?password=a@${PW}`, '<redacted-url>'],
    ['the query, after a slash in userinfo', url(`user-example:a/b`, `${HOST}?password=c@${PW}`), '<redacted-url>'],
    ['a parameter gbrain does not know', `postgres://${HOST}?user=user-example&PGPASS=${PW}`, `postgres://${HOST}?user=***&PGPASS=***`],
    ['a fragment that holds an @', url('user-example:abc', `${HOST}#a@${PW}`), '<redacted-url>'],
    ['a fragment that holds an @, right after the port', url('user-example:abc', `db.example.com:5432#a@${PW}`), '<redacted-url>'],
    ['a fragment that holds an @, without userinfo', `postgres://${HOST}#a@${PW}`, '<redacted-url>'],
    ['a slash, and a fragment that holds an @', url(`user-example:abc/${PW}`, `${HOST}#a@${PW}`), '<redacted-url>'],
    ['the name of a shown parameter that takes free text', url(`user-example:12?application_name=${PW}`, HOST), '<redacted-url>'],
    ['the name of that parameter, before a bare host', url(`user-example:12?application_name=${PW}`, 'h'), '<redacted-url>'],
    ['the name of that parameter, after a slash', url(`user-example:12/${PW}?application_name=tail`, HOST), '<redacted-url>'],
    ['the name of that parameter, after a slash, before a bare host', url(`user-example:12/${PW}?application_name=tail`, 'db.example.com'), '<redacted-url>'],
    ['the name of that parameter, after an @', url(`user-example:p@12?application_name=${PW}`, HOST), '<redacted-url>'],
    ['the PIN of a key on a token', `postgres://${HOST}?sslkey=${encodeURIComponent(`pkcs11:token=t;pin-value=${PW}`)}`, `postgres://${HOST}?sslkey=***`],
    ['an address as application_name', `postgres://${HOST}?application_name=${url(`user-example:${PW}`, 'h')}`, '<redacted-url>'],
    ['an encoded address as application_name', `postgres://${HOST}?application_name=${encodeURIComponent(url(`user-example:${PW}`, 'h'))}`, `postgres://${HOST}?application_name=***`],
    ['an address encoded twice as application_name', `postgres://${HOST}?application_name=${encodeURIComponent(encodeURIComponent(url(`user-example:${PW}`, 'h')))}`, `postgres://${HOST}?application_name=***`],
    ['an encoded pair as host', `postgres:///app?host=${encodeURIComponent(`user-example:${PW}@h`)}`, 'postgres:///app?host=***'],
    ['an encoding that cannot be read', `postgres://${HOST}?application_name=%ZZ${PW}`, `postgres://${HOST}?application_name=***`],
    ['a fragment after the query', `postgres://${HOST}?sslmode=require#a&application_name=${PW}`, '<redacted-url>'],
    ['a fragment', url('user-example:abc', `${HOST}#${PW}`), '<redacted-url>'],
    ['a space', url(`user-example:abc ${PW}`, HOST), `postgres://***@${HOST}`],
    ['a line break', url(`user-example:abc/\n${PW}`, HOST), '<redacted-url>'],
    ['capitals in the scheme', url(`user-example:abc/${PW}`, HOST).replace('postgres', 'POSTGRES'), '<redacted-url>'],
    ['an @, and capitals in the scheme', url(`user-example:a@${PW}`, HOST).replace('postgres', 'POSTGRES'), `POSTGRES://***@${HOST}`],
    ['the name of the free-text parameter, after a slash, before a one-word host', url(`user-example:12/${PW}?application_name=tail`, 'h'), '<redacted-url>'],
    ['an empty port, and an @ in the fragment', url('user-example:abc', `db.example.com:/app#a@${PW}`), '<redacted-url>'],
    ['an empty port, and an @ in the database name', url('user-example:abc', `db.example.com:/app@${PW}`), '<redacted-url>'],
    ['another scheme', url(`user-example:${PW}`, HOST).replace('postgres', 'mysql'), '<redacted-url>'],
  ])('%s', (_name, input, shown) => {
    const out = redactPgUrl(input);
    expect(out).toBe(shown);
    expect(out).not.toContain(PW);
    expect(out).not.toContain('user-example');
    expect(redactDeep({ nested: [input] })).toEqual({ nested: [/postgres/i.test(input) ? shown : input] });
  });

  test.each(['db', 'db.example.com:6543/app', '[::1]:5432/app', 'h1:5432,h2:5433/app', '/app?host=/var/run/postgresql', '%2Fvar%2Frun/app',
    'db/app?application_name=gbrain%20serve%3A101%3Aab', 'db?sslmode=verify-full&sslrootcert=/etc/ssl/ca.pem', 'db/app-1_x%20y'])('an address without a credential stays readable: %s', (rest) => {
    expect(redactPgUrl(`postgresql://${rest}`)).toBe(`postgresql://${rest}`);
    expect(redactPgUrl(`postgresql://alice:pw@${rest}`)).toBe(`postgresql://***@${rest}`);
  });
});

test('redactPgUrl with an @ in the database name', () => {
  const rest = ['db.example.com:5432/team', 'prod'].join('@');
  expect(redactPgUrl(`postgres://alice:pw@${rest}`)).toBe('<redacted-url>');
  expect(redactPgUrl(`postgres://${rest}`)).toBe('<redacted-url>');
});

describe('redactDeep', () => {
  test('redacts URL inside an object', () => {
    const input = { url: 'postgresql://user:pass@host:5432/db', port: 5432 };
    const out = redactDeep(input);
    expect(out.url).toBe('postgresql://***@host:5432/db');
    expect(out.port).toBe(5432);
  });

  test('redacts URLs inside arrays', () => {
    const input = ['postgresql://u:p@host/db', 'safe string'];
    expect(redactDeep(input)).toEqual([
      'postgresql://***@host/db',
      'safe string',
    ]);
  });

  test('preserves non-URL strings', () => {
    expect(redactDeep('hello world')).toBe('hello world');
  });

  test('handles nested objects', () => {
    const input = { config: { primary: 'postgresql://u:p@h/d', secondary: { url: 'postgres://u:p@h2/d' } } };
    const out = redactDeep(input);
    expect(out.config.primary).toBe('postgresql://***@h/d');
    expect(out.config.secondary.url).toBe('postgres://***@h2/d');
  });
});

describe('redactUrlsInText', () => {
  // Fixture credential URLs are ASSEMBLED at runtime (scheme + userinfo +
  // host concatenated) so the source text never contains a span the
  // pre-push credential scanner would flag — the values are synthetic, but
  // the assembled runtime shape is exactly what the redactor must catch.
  const cred = (scheme: string, userinfo: string, rest: string) => `${scheme}://${userinfo}@${rest}`;

  test('redacts a credential-bearing URL embedded in an error message', () => {
    expect(redactUrlsInText(`connect failed: ${cred('postgresql', 'alice:sekrit', 'db.example.com:5432/x')} timeout`))
      .toBe('connect failed: postgresql://***@db.example.com:5432/x timeout');
  });

  test('a raw @ inside the password cannot leak its tail (greedy match)', () => {
    expect(redactUrlsInText(cred('postgresql', 'alice:p@ssw@rd', 'db.example.com:5432/x')))
      .toBe('postgresql://***@db.example.com:5432/x');
  });

  test('redacts non-postgres schemes too', () => {
    expect(redactUrlsInText(`fetch ${cred('https', 'token:gxp_notreal', 'example.com/o/r')} failed`))
      .toBe('fetch https://***@example.com/o/r failed');
  });

  test('passes through text without userinfo URLs', () => {
    expect(redactUrlsInText('connect ECONNREFUSED 127.0.0.1:5432')).toBe('connect ECONNREFUSED 127.0.0.1:5432');
    expect(redactUrlsInText('postgresql://host:5432/db has no userinfo')).toBe('postgresql://host:5432/db has no userinfo');
  });

  test('redacts multiple URLs in one message', () => {
    expect(redactUrlsInText(`a ${cred('postgres', 'u:p', 'h1/d')} b ${cred('postgres', 'u2:p2', 'h2/d')}`))
      .toBe('a postgres://***@h1/d b postgres://***@h2/d');
  });
});

describe('redactUrlsInText — libpq keyword/value form', () => {
  test('password=... in a libpq-style connection error is scrubbed', () => {
    expect(redactUrlsInText('invalid connection string: password=hunter2 user=alice host=db'))
      .toBe('invalid connection string: password=*** user=alice host=db');
  });

  test('case-insensitive and sslpassword too', () => {
    expect(redactUrlsInText('PASSWORD=abc sslpassword=def host=h'))
      .toBe('PASSWORD=*** sslpassword=*** host=h');
  });
});

describe('stripUrlSecrets — userinfo stops at the authority', () => {
  const url = (...parts: string[]) => parts.join('');

  test('an @ inside a query value never lets the token after it survive', () => {
    expect(stripUrlSecrets(`see ${url('https://host.example/mcp?login=alice@example.com&tok', 'en=qtok123')} now`))
      .toBe('see https://host.example/mcp now');
  });

  test('an @ inside the path keeps the real host', () => {
    expect(stripUrlSecrets(url('https://host.example/a/@b?tok', 'en=qtok123'))).toBe('https://host.example/a/@b');
  });

  test('userinfo holding an @ is still removed whole', () => {
    expect(stripUrlSecrets(url('https://', 'u:p@ss', '@host.example/mcp'))).toBe('https://host.example/mcp');
  });
});
