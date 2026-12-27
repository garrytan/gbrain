/**
 * Email addresses in imported chats and compiled context stay as written. Text that only has the shape of one stays
 * hidden, as it was before addresses were kept. Synthetic values only.
 */
import { expect, test } from 'bun:test';
import { hideLoginAddresses, sureLogins } from '../src/core/address-logins.ts';
import { scanLogins } from '../src/core/context/sensitivity-scan.ts';
import { DEFAULT_PRIVATE_PATTERNS } from '../src/core/skillpack/harvest-lint.ts';

const hide = (text: string) => hideLoginAddresses(text, () => '[hidden]');

const HIDDEN = String.raw`smtp://sam:lettuce1@mail.example.test:587
smtp://sam:'lettuce1@mail.example.test:587
smtp://sam:let/lettuce1@mail.example.test:587
postgres://sam:'lettuce1@db.example.test:5432/app
https://sam:'lettuce1@api.example.test/v1
{"smtp":"smtp://sam:\"lettuce1@mail.example.test:587"}
https://lettuce1@git.example.test/repo
//registry.example.test/:lettuce1@npm.example.test
curl -x sam:let*lettuce1@proxy.example.test http://example.test
curl -x sam:let|lettuce1@proxy.example.test http://example.test
curl -x email:lettuce1@proxy.example.test http://example.test
curl -x josé:lettuce1@proxy.example.test http://example.test
curl -u sam:let*p@lettuce1.example https://api.example.test
http_proxy=google:lettuce1@proxy.example.test
sqlplus sam/let/lettuce1@db.example.test
unzip -Plettuce1@tulip.example archive.zip
redis-cli -a lettuce1@tulip.example ping
my password is $lettuce1@tulip.example
The password for staging is lettuce1@tulip.example
The password is now lettuce1@tulip.example
We changed the password to lettuce1@tulip.example
lettuce1@tulip.example is the new password
token: lettuce1@tulip.example
login: sam / lettuce1@tulip.example
{"smtpPass": "lettuce1@tulip.example"}
{"contrase\u00f1a": "lettuce1@tulip.example"}
PASSWORD_DB=lettuce1@tulip.example
| password | lettuce1@tulip.example |
密码：lettuce1@tulip.example`.split('\n').concat('password:\n          lettuce1@tulip.example', '| name | password |\n|---|---|\n| sam | lettuce1@tulip.example |');

const KEPT = String.raw`Write to alice@example.test about it.
Alice <alice@example.test>, Bob <bob@example.test>
{"email":"alice@example.test","url":"https://example.test"}
{"url":"https://example.test/a:b","owners":["alice@example.test","bob@example.test"]}
{\"url\":\"https://example.test\",\"email\":\"alice@example.test\"}
{"text":"Contact:\nalice@example.test"}
**Email:**alice@example.test
[Alice](mailto:alice@example.test)
mailto:alice@example.test?cc=bob@example.test
邮箱：alice@example.test
https://acme.example,alice@acme.example
2026-12-27T10:00:00Z,alice@example.test,login
https://app.example.test/users/alice@example.test
https://app.example.test/?a=1&guest=alice@example.test
git clone git@github.com:acme/shop.git
ssh://git@github.com/acme/shop.git
/Users/alice/Library/CloudStorage/GoogleDrive-alice@example.test/My Drive
ssh alice@h1.example.test:22
the password for alice@example.test was reset
I sent the password to alice@example.test
login: alice@example.test
o'brien@example.test
alice@example.test;bob@example.test`.split('\n');

test('text that only looks like an email address stays hidden', () => {
  for (const text of HIDDEN) {
    expect(hide(text)).toContain('[hidden]');
    expect(hide(text)).not.toContain('lettuce1');
  }
});

test('an ordinary email address stays as written', () => {
  for (const text of KEPT) expect(hide(text)).toBe(text);
});

test('what one text names as a login is hidden in the others too, an ordinary address is not', () => {
  const said = sureLogins(['The password for staging is lettuce1@tulip.example', 'password reset alice@example.test', 'smtp://sam:lettuce2@mail.example.test:587']);
  const mark = () => '[hidden]';
  expect(hideLoginAddresses('I used lettuce1@tulip.example and lettuce2@mail.example.test, thanks alice@example.test', mark, said)).toBe('I used [hidden] and [hidden], thanks alice@example.test');
});

test('it finds nothing that is no address, and long lines take no time', () => {
  expect(DEFAULT_PRIVATE_PATTERNS.some(source => source.includes('@'))).toBe(true);
  const started = performance.now();
  for (const text of ['"a'.repeat(50_000), 'a=b,'.repeat(50_000), 'password '.repeat(20_000), 'login x/'.repeat(20_000), '\\u0041'.repeat(30_000), '@'.repeat(100_000)]) hide(`${text} b@example.test`);
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(hide('react@18.2.0 @alice a@b')).toBe('react@18.2.0 @alice a@b');
});

test('a page with an address and a password beside it is left out of compiled context', () => {
  const found = (text: string) => scanLogins(text, { allowlist: [], blocklistRe: null, patterns: [] }).length > 0;
  for (const line of ['| sam@example.test | correct-lettuce-battery-staple |', '| sam@example.test | Lettuce#Tulip |', '| sam@example.test | LETTUCE2026 |', 'The shop account is sam@example.test with password "correctlettuce"',
    'sam@example.test pw: lettuce', 'sam@example.test:lettucegarden', 'sam@example.test PIN 4711']) expect([line, found(line)]).toEqual([line, true]);
  for (const line of ['Sam (sam@example.test) handles password resets, GBRA-12 and the Q3-2026 plan.', '| sam@example.test | CTO | Acme |', 'sam@example.test - co-founder of Widget-Co', 'sam@example.test owns SOC2 and ISO27001',
    'correct-lettuce-battery-staple is a password without an address']) expect([line, found(line)]).toEqual([line, false]);
});
