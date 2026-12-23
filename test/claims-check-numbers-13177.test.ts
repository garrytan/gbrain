/**
 * #13177: `gbrain claims check` reads a number the way its text writes it, so a draft is never approved with a number ten
 * or a thousand times the allowed one, and it says when a number can be read two ways instead of approving it.
 *
 * Protects: decimal commas, dots, spaces and apostrophes between thousands, scale and percent words of other languages,
 * Chinese, Japanese and Korean units, digits of other scripts, words in any script; English verdicts, among them the ones
 * that look alike (3.125% is not 3125%); and the operation for a local and a remote caller on both engines.
 * Fails when: a wrong number is supported, a right one written another way is a conflict, or `1.250` is settled by a guess.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runClaims } from '../src/commands/claims.ts';
import { allowedLines, checkClaim, extractClaims } from '../src/core/claims/check.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

function check(draft: string, ...allowed: string[]) {
  const lines = allowedLines({ slug: 'company/facts', source_id: 'default', body: allowed.map((text, i) => `- 2026-01-0${i + 1}: ${text} Source: billing export.`).join('\n') });
  return extractClaims(draft).map(claim => checkClaim(claim, lines));
}
const verdicts = (draft: string, ...allowed: string[]) => check(draft, ...allowed).map(claim => claim.status);

test.each([
  ['Der Umsatz stieg um 85 %.', 'Der Umsatz stieg um 8,5 %.'],
  ['Der Umsatz stieg um 125 Prozent.', 'Der Umsatz stieg um 12,5 Prozent.'],
  ['Le chiffre progresse de 12,5 %.', 'Le chiffre progresse de 1,25 %.'],
  ['The rate is 31416.', 'The rate is 3,1416.'],
  ['Wir haben 2,5 Milliarden Nutzer.', 'Wir haben 2,5 Millionen Nutzer.'],
  ['Tenemos 2 mil millones de usuarios.', 'Tenemos 2 millones de usuarios.'],
  ['Mamy 3 miliardy klientów.', 'Mamy 3 miliony klientów.'],
  ['We raised 5 crore from investors.', 'We raised 5 lakh from investors.'],
  ['Nous avons 1 250 clients payants.', 'Nous avons 1 250 000 clients payants.'],
  ["The fund holds 1'250 shares.", "The fund holds 1'250'000 shares."],
  ['Ingresos de 1.250 millones de euros.', 'Ingresos de 1,25 millones de euros.'],
  ['当社の顧客は120社です。', '当社の顧客は12社です。'],
  ['当社の売上は3億円です。', '当社の売上は3万円です。'],
  ['当社の売上は3億円です。', '当社の売上は3億5000万円です。'],
  ['我们的客户增长了百分之85。', '我们的客户增长了百分之8.5。'],
  ['고객은 120명입니다.', '고객이 12명입니다.'],
  ['У нас 120 платящих клиентов.', 'У нас 12 платящих клиентов.'],
  ['عدد العملاء ١٢٠ عميل', 'عدد العملاء ١٢ عميل'],
])('another number is a conflict: %s', (draft, allowed) => expect(verdicts(draft, allowed)).toEqual(['conflicts']));

test.each([
  ['Der Umsatz stieg um 8,5 Prozent.', 'Der Umsatz stieg um 8,5 %.'],
  ['Our revenue grew by 8.5%.', 'Unser revenue grew um 8,5 %.'],
  ['Der Umsatz lag bei 1.250.000,50 Euro.', 'Der Umsatz lag bei 1.250.000,5 Euro.'],
  ['Tenemos 1.250.000 clientes en Francia.', 'Tenemos 1250000 clientes en Francia.'],
  ['Nous avons 1\u202f250 clients payants.', 'Nous avons 1250 clients payants.'],
  ['Nous avons 1 250 clients payants.', 'Nous avons 1250 clients payants.'],
  ['Wir haben 2,5 Mio. Nutzer.', 'Wir haben 2.500.000 Nutzer.'],
  ['Tenemos 1.250 clientes.', 'Tenemos 1.250 clientes.'],
  ['当社の顧客は12社です。', '当社の顧客は１２社です。'],
  ['当社の売上は3億5000万円です。', '当社の売上は350000000円です。'],
  ['고객은 12명입니다.', '고객이 12명입니다.'],
  ['У нас 12 платящих клиентов.', 'У нас 12 платящих клиентов.'],
])('the same number is supported: %s', (draft, allowed) => expect(verdicts(draft, allowed)).toEqual(['supported']));

test('a number that can be read two ways is named with both, and never supported by a guess', () => {
  const line = { slug: 'company/facts', line: 1 };
  expect(check('Tenemos 1.250 clientes.', 'Tenemos 1250 clientes.')).toMatchObject([{ status: 'not_found', unclear: { number: '1.250', readings: [1.25, 1250], line } }]);
  expect(check('Wir haben 1,25 Kunden je Filiale.', 'Wir haben 1.25 Kunden je Filiale.')).toMatchObject([{ status: 'supported' }]);
  expect(check('Revenue is 1.25 million euros.', 'Der Umsatz (revenue) ist 1.250 Millionen Euro.')).toMatchObject([{ status: 'not_found', unclear: { number: '1.250 Millionen', readings: [1.25e6, 1.25e9], line } }]);
  // Another number of the same text settles it.
  expect(verdicts('Wir haben 1.250 Kunden und 8,5 % Wachstum.', 'Wir haben 1250 Kunden.', 'Wachstum 8,5 %.')).toEqual(['supported']);
  // A newer line that may say the same leaves the older one unproven.
  expect(check('Tenemos 1.250 clientes.', 'Tenemos 1.250 clientes.', 'Tenemos 1250 clientes.')).toMatchObject([{ status: 'not_found', unclear: { number: '1.250' } }]);
  expect(verdicts('Tenemos 1.250 clientes activos.', 'Tenemos 1250 clientes activos.', 'Tenemos 1300 clientes activos.')).toEqual(['conflicts']);
});

test('a percent sign after a Chinese, Japanese or Korean unit counts', () => {
  for (const percent of ['%', ' %', '％', ' percent']) {
    expect(verdicts(`Growth was 3万${percent}.`, 'Growth was 30000.')).toEqual(['conflicts']);
    expect(verdicts(`Growth was 3万${percent}.`, 'Growth was 30000%.')).toEqual(['supported']);
  }
  expect(verdicts('Growth was 3万.', 'Growth was 3万%.')).toEqual(['conflicts']);
});

test.each([
  ['Die Marge lag bei 8,5 %.', 'Die Marge lag bei -8,5 %.', 'conflicts'],
  ['Die Marge lag bei -8,5 Prozent.', 'Die Marge lag bei −8,5 %.', 'supported'],
  ['Ergebnis: -2,5 Mio. Euro.', 'Das Ergebnis war -2.500.000 Euro.', 'supported'],
  ['利益は3億円です。', '利益は-3億円です。', 'conflicts'],
  ['利益は－3億円です。', '利益は-300000000円です。', 'supported'],
  ['利益は5億円です。', '利益は3億円-5億円です。', 'supported'],
  ['Der Preis stieg um 12 Mio. €.', 'Der Preis stieg um 10 Mio €-12 Mio €.', 'supported'],
])('a minus sign counts in every language, a range has none: %s', (draft, allowed, status) => expect(verdicts(draft, allowed)).toEqual([status] as ReturnType<typeof verdicts>));

test('a draft that names no language takes the thousands space of the line it is compared with', () => {
  expect(verdicts('Clients: 1 250.', 'Nous avons 1 250 clients.')).toEqual(['supported']);
  expect(verdicts('Nous avons 1 250 clients.', 'Clients: 1 250.')).toEqual(['supported']);
  expect(verdicts('Clients: 1 250.', 'Nous avons 1 250 000 clients.')).toEqual(['conflicts']);
  expect(verdicts('Clients: 1 250.', 'Nous avons 1 250 clients.', 'Nous avons 1 300 clients.')).toEqual(['conflicts']);
  expect(verdicts('Clients: 1 250.', 'Nous avons 250 clients et 1 bureau.')).toEqual(['conflicts']);
  expect(verdicts('Phase 2 100 users.', 'The phase 2 users are 100.', 'Nous avons 2 100 clients.')).toEqual(['supported']);
});

test('two numbers of one sentence are each checked with their own words', () => {
  expect(verdicts('Der Umsatz stieg um 5 % und die Kundenzahl um 8 %.', 'Der Umsatz stieg um 8 %.', 'Die Kundenzahl stieg um 5 %.')).toEqual(['conflicts']);
  expect(verdicts('売上は3億円です。顧客は12社です。', '売上は3億円です。', '顧客は15社です。')).toEqual(['supported', 'conflicts']);
});

test('the same number about something else is not support', () => {
  expect(verdicts('当社の社員は12人です。', '当社の顧客は12社です。')).toEqual(['not_found']);
  expect(verdicts('85 % der Kunden bleiben.', '85 % der Rechnungen sind bezahlt.')).toEqual(['not_found']);
});

test.each([
  ['Revenue grew by 85% in 2026.', 'Revenue grew by 8.5% in 2026.', 'conflicts'],
  ['The rate is 3.125% on loans.', 'The rate is 3.125% on loans.', 'supported'],
  ['The rate is 3125% on loans.', 'The rate is 3.125% on loans.', 'conflicts'],
  ['It answers in 250 seconds.', 'It answers in 0.250 seconds.', 'conflicts'],
  ['Revenue is $1250 million this year.', 'Revenue is $1.250 million this year.', 'conflicts'],
  ['Revenue is $1.25 million this year.', 'Revenue is $1.250 million this year.', 'supported'],
  ['We have 2,100 paying users.', 'We have 2100 paying users.', 'supported'],
  ['We run 1,250 rooms in Las Vegas and Los Angeles.', 'We run 1250 rooms in Las Vegas and Los Angeles.', 'supported'],
  ['Las Vegas rooms: 1,250.', 'Las Vegas rooms: 1250.', 'supported'],
  ['Revenue is $1,250,000.50 this year.', 'Revenue is $1.2500005 million this year.', 'supported'],
  ['We signed 5 B2B customers.', 'We signed 5 customers in B2B.', 'supported'],
  ['Phase 2 100 users joined.', 'Phase 2 joined 100 users.', 'supported'],
])('English is read as before: %s', (draft, allowed, status) => expect(verdicts(draft, allowed)).toEqual([status] as ReturnType<typeof verdicts>));

for (const backend of testBackends()) describe(`[${backend}] check_claims`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await importFromContent(engine, 'company/facts', '---\ntype: facts\ntitle: Company facts\nclaims: allowed\n---\n\n- 2026-01-01: Der Umsatz stieg um 8,5 %. Source: Buchhaltung.\n- 2026-01-01: Wir haben 1250 Kunden. Source: CRM.\n', { noEmbed: true, sourceId: 'default' });
  }, 180_000);
  afterAll(() => close());

  test.each([false, true])('a caller with remote=%p gets the verdicts and the two readings', async remote => {
    const op = operations.find(o => o.name === 'check_claims')!;
    const ctx = { engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default' };
    const result = await op.handler(ctx as never, { text: 'Der Umsatz stieg um 85 %.\nDer Umsatz stieg um 8,5 %.\nWir haben 1.250 Kunden.' } as never);
    expect(result).toMatchObject({ claims: [{ status: 'conflicts' }, { status: 'supported' }, { status: 'not_found', unclear: { number: '1.250', readings: [1.25, 1250], line: { slug: 'company/facts' } } }], summary: { supported: 1, conflicts: 1, not_found: 1 } });
  });

  test('the command prints both readings', async () => {
    const out: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
    try { await runClaims(engine, ['check', 'Wir haben 1.250 Kunden.']); } finally { log.mockRestore(); }
    expect(out.join('\n')).toContain('1.250 can be 1.25 or 1250');
  });
});
