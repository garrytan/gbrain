/**
 * Email addresses in imported chats and compiled context stay as written. Text that only has the shape of one stays
 * hidden, as it was before addresses were kept. Synthetic values only.
 */
import { expect, test } from 'bun:test';
import { loginSpans, sureLogins } from '../src/core/address-logins.ts';
import { scanLogins } from '../src/core/context/sensitivity-scan.ts';
import { DEFAULT_PRIVATE_PATTERNS } from '../src/core/skillpack/harvest-lint.ts';

const hideAll = (text: string, sure: ReadonlySet<string> = new Set()) => loginSpans(text, sure).reverse().reduce((out, { start, end }) => out.slice(0, start) + '[hidden]' + out.slice(end), text);
const hide = (text: string) => hideAll(text);

// Written this way so that the scanner for committed keys doesn't take the made-up examples for real ones.
const CURL = 'curl';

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
mysql -u root -p'lettuce1@tulip.example' appdb
mysql -u root -p!lettuce1@tulip.example appdb
docker login -u sam -p "lettuce1@tulip.example"
export http_proxy="google:lettuce1@proxy.example.test"
${CURL} --proxy google:lettuce1@proxy.example.test http://example.test
${CURL} --user 'email:lettuce1@tulip.example' https://api.example.test
SMTP_PASS_PROD=lettuce1@tulip.example
DBPASS=lettuce1@tulip.example
{"dbPassStaging":"lettuce1@tulip.example"}
master_key: lettuce1@tulip.example
Authorization: Bearer lettuce1@tulip.example
pw: a!lettuce1@tulip.example
New password on the prod account: lettuce1@tulip.example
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
密码：lettuce1@tulip.example
dbpass=lettuce1@tulip.example
https://api.example.test/hook?authtoken=lettuce1@tulip.example
pw2: lettuce1@tulip.example
db_pass1=lettuce1@tulip.example
Reset password to: lettuce1@tulip.example
redis-cli --pass lettuce1@tulip.example ping
mysql -u root -p'a=lettuce1@tulip.example' appdb
redis-cli -a=lettuce1@tulip.example ping
The pw on staging is lettuce1@tulip.example
DB_PASS="o'lettuce1@tulip.example"
proxy: google:lettuce1@proxy.example.test
curl --user google:p!lettuce1@api.example.test
Authorization: Digest lettuce1@tulip.example
ENV DB_PASS lettuce1@tulip.example
<token>lettuce1@tulip.example</token>
<clientSecret>lettuce1@tulip.example</clientSecret>
{"name": "DB_PASS", "value": "lettuce1@tulip.example"}
<add key="ApiKey" value="lettuce1@tulip.example" />
requirepass lettuce1@tulip.example
user default on >lettuce1@tulip.example ~* +@all
REDISCLI_AUTH=lettuce1@tulip.example
_auth=lettuce1@tulip.example
APP_KEY=lettuce1@tulip.example
keytool -importkeystore -storepass lettuce1@tulip.example -keypass lettuce1@tulip.example
${CURL} --user from:lettuce1@tulip.example https://api.example.test
gh secret set DB_PASS --body "lettuce1@tulip.example"
aws ssm put-parameter --name /prod/db_pass --type SecureString --value lettuce1@tulip.example
bindpw lettuce1@tulip.example
<Pass encoding="plain">lettuce1@tulip.example</Pass>
https://api.example.test/v1/models?key=lettuce1@tulip.example
echo lettuce1@tulip.example | docker login -u sam --password-stdin
Authorization: ApiKey lettuce1@tulip.example
PresharedKey = lettuce1@tulip.example
truststorepass=lettuce1@tulip.example
Password (prod): lettuce1@tulip.example
DB_PASS_USER=lettuce1@tulip.example
STRIPE_KEY=lettuce1@tulip.example
{"pat": "lettuce1@tulip.example"}
keytool -importkeystore -srcstorepass lettuce1@tulip.example -deststorepass lettuce1@tulip.example
https://sam:let&a=lettuce1@api.example.test/v1
https://let&a=lettuce1@git.example.test/repo`.split('\n').concat('password:\n          lettuce1@tulip.example', 'What is the pw?\nlettuce1@tulip.example', '| name | password |\n|---|---|\n| sam | lettuce1@tulip.example |',
  'Here is the list, sorted:\nuser,password\nsam,lettuce1@tulip.example', 'Accounts:\nuser\tpass\nsam\tlettuce1@tulip.example',
  "mysql -u root \\\n  -p'lettuce1@tulip.example' \\\n  appdb", 'redis-cli \\\n  -h cache.example.test \\\n  -a lettuce1@tulip.example ping',
  '## Password\n\nlettuce1@tulip.example', '**Password**\n\n`lettuce1@tulip.example`', 'echo lettuce1@tulip.example | sudo -S apt update', "echo 'lettuce1@tulip.example' | sudo -k -S -u root true", 'lettuce1@tulip.example (the new password)', '`lettuce1@tulip.example` (password)',
  'env:\n  - name: API_TOKEN\n    value: lettuce1@tulip.example', '{\n  "name": "DB_PASS",\n  "value": "lettuce1@tulip.example"\n}');

const KEPT = String.raw`Write to alice@example.test about it.
alice@example.test (who asked for the password)
echo alice@example.test | sudo -s tee /etc/owner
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
alice@example.test;bob@example.test
{"slug":"people/alice","email":"alice@example.test"}
{"tz":"America/Los_Angeles","email":"alice@example.test"}
{"token":"abc","email":"alice@example.test"}
{"emails":["alice@example.test","bob@example.test"]}
curl -d '{"email":"alice@example.test"}' https://api.example.test
http://localhost:3000/users/alice@example.test
12/27/2026,alice@example.test,joined
Alice,VP/Eng,alice@example.test
Please pass alice@example.test the slides.
We identified alice@example.test as the contact.
author: alice@example.test
Test pass rate: 90%, ask alice@example.test
rsync -avz ./x alice@h1.example.test:/srv/x
{"userKey":"alice@example.test","sortKey":"bob@example.test"}
{"slug":"people/alice","to":"mailto:alice@example.test"}
https://app.example.test/login/users/alice@example.test
{"tokenOwner":"alice@example.test","secret_contact":"bob@example.test"}
<email>alice@example.test</email>
<span class="token">alice@example.test</span>
{"name":"GIT_AUTHOR_EMAIL","value":"alice@example.test"}
{"name":"TOKEN_OWNER","value":"alice@example.test"}
PRIMARY_KEY=alice@example.test
gcloud projects add-iam-policy-binding shop --member=serviceAccount:bot@shop.example.test --role=roles/viewer
TOKEN_USER=alice@example.test
{"tokenUser":"alice@example.test"}
PASSWORD_OWNER=alice@example.test
PASSWORD_RESET_EMAIL=alice@example.test
See [[people/alice@example.test]] for notes.
[Profile](/users/alice@example.test), [Notes](people/alice@example.test)
<a href="/users/alice@example.test">Profile</a>
Updated people/alice@example.test.md
https://accounts.example.test/auth?redirect_uri=https://app.example.test&login_hint=alice@example.test
https://app.example.test/search?q=from:alice@example.test
gcloud auth print-identity-token --impersonate-service-account=alice@example.test
ssh://alice@example.test
sftp://alice@example.test/uploads
LOOKUP_KEY=alice@example.test
https://accounts.example.test/auth?redirect_uri=http://localhost:3000&login_hint=alice@example.test
https://auth.example.test/login?next=http://127.0.0.1:8080&email=alice@example.test
<a href="/team">alice@example.test</a>
2026-12-27T11:00:00Z,/api/users,alice@example.test
12/27/2026,11:00:00,alice@example.test
{"name":"PASSWORD_RESET_EMAIL","value":"alice@example.test"}
{"passwordOwner":"alice@example.test"}
1Password: alice@example.test
LastPass: alice@example.test`.split('\n').concat('Hi team, please pass this along to everyone.\nAlso, alice@example.test joins tomorrow.', '| alice@example.test | pass |\n| bob@example.test | fail |', 'Best,\nAlice\nalice@example.test',
  '| field | value |\n|---|---|\n| status | pass |\n| contact | alice@example.test |', 'key,value\nci_check,pass\nowner,alice@example.test', '| item | detail |\n|---|---|\n| fix | token refresh |\n| owner | alice@example.test |',
  '## Token refresh\n\nalice@example.test will deploy the fix tomorrow.', 'All tests pass!\n\nalice@example.test, can you take a look?', 'git send-email \\\n  --to alice@example.test', 'env:\n  - name: ADMIN_EMAIL\n    value: alice@example.test', 'env:\n  - name: PASSWORD_OWNER\n    value: alice@example.test');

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
  expect(hideAll('I used lettuce1@tulip.example and lettuce2@mail.example.test, thanks alice@example.test', said)).toBe('I used [hidden] and [hidden], thanks alice@example.test');
  expect([...sureLogins(['Here is who has the API token:\nalice@example.test has admin access.'])]).toEqual([]);
  for (const text of ['Authorization: Bearer lettuce1@tulip.example', "ALTER USER 'sam'@'localhost' IDENTIFIED BY 'lettuce1@tulip.example'", "CREATE USER sam WITH PASSWORD 'lettuce1@tulip.example'", 'unzip -Plettuce1@tulip.example a.zip', 'machine api.example.test login sam password lettuce1@tulip.example', 'ENV POSTGRES_PASSWORD lettuce1@tulip.example',
    'npm config set //registry.example.test/:_authToken lettuce1@tulip.example', '<password>lettuce1@tulip.example</password>'])
    expect(hideAll('Try lettuce1@tulip.example again.', sureLogins([text]))).toBe('Try [hidden] again.');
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
