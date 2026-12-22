/**
 * sb2-02 Step 1 (GST-5459): zero-DB structural/proper-noun/symbol discriminator
 * guard and pure Fellegi-Sunter corpus-IDF veto predicate.
 *
 * Pure unit tests (no DB, no network). Uses public-safe generic placeholders
 * only (R34/R133).
 */
import { describe, expect, test } from 'bun:test';
import {
  claimsDiverge, claimsDivergeWithVeto, cosineVerdict, wouldDedupSamePage,
} from '../../src/core/facts/capture-dedup.ts';
import {
  computeIdf, evaluateDedupVeto, evaluateIdfVeto, evaluateStructuralDiscriminator,
  extractOperatorTriples, idfVetoFires, isTitleCaseSentence, parseDedupVetoMode,
  structuralDiscriminatorDiverges, tokenizeForVeto, type CorpusDfLookup,
} from '../../src/core/facts/idf-veto.ts';

describe('Tier A signed numbers (mode-gated under symbol; legacy claimsDiverge stays unsigned)', () => {
  test.each([
    ['-5 vs 5', 'Temp dropped to -5 C', 'Temp reached 5 C'],
    ['-10% vs +10%', 'Margin dropped to -10%', 'Margin climbed to +10%'],
    ['-10% vs 10%', 'Delta fell to -10%', 'Delta reached 10%'],
    ['-$50 vs $50', 'Balance hit -$50', 'Balance reached $50'],
    ['unicode minus −5 vs 5', 'Temp dropped to −5 C', 'Temp reached 5 C'],
    ['repeated magnitude multiset -5 & 5 vs -5 & -5', 'Limits are -5 and 5', 'Limits are -5 and -5'],
    ['attached unit -5ms vs 5ms', 'Clock offset reached -5ms', 'Clock offset was 5ms'],
    ['attached unit -10px vs 10px', 'Margin shifted -10px', 'Margin shifted 10px'],
  ])('vetoes %s under on, observes under shadow, and skips under off', (_label, a, b) => {
    expect(claimsDiverge(a, b)).toBe(false);
    const res = evaluateStructuralDiscriminator(a, b);
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('symbol');

    const observed: string[] = [];
    expect(claimsDivergeWithVeto(a, b, { mode: 'on', onVeto: v => observed.push(v.reason ?? '') })).toBe(true);
    expect(claimsDivergeWithVeto(a, b, { mode: 'shadow', onVeto: v => observed.push(v.reason ?? '') })).toBe(false);
    expect(claimsDivergeWithVeto(a, b, { mode: 'off', onVeto: v => observed.push(v.reason ?? '') })).toBe(false);
    expect(observed).toEqual(['symbol', 'symbol']);
  });

  test('matching signed numbers, +5 vs 5, -0 vs 0, and unsigned differences do not falsely trigger signed-number veto', () => {
    expect(structuralDiscriminatorDiverges('Temp dropped to -5 C', 'Temperature fell to -5 C')).toBe(false);
    expect(structuralDiscriminatorDiverges('Temp dropped to −5 C', 'Temperature fell to -5 C')).toBe(false);
    expect(structuralDiscriminatorDiverges('Margin climbed +5%', 'Margin grew 5%')).toBe(false);
    expect(structuralDiscriminatorDiverges('Delta hit -0%', 'Delta reached 0%')).toBe(false);
    expect(structuralDiscriminatorDiverges('Clock offset hit -0ms', 'Clock offset reached 0ms')).toBe(false);
    expect(structuralDiscriminatorDiverges('Temp dropped to -5 in winter', 'Temp fell to -5 during winter')).toBe(false);
    expect(structuralDiscriminatorDiverges('Use -5 % tolerance', 'Use -5% tolerance')).toBe(false);
    expect(structuralDiscriminatorDiverges('Budget is $100', 'Budget is $200')).toBe(false);
    expect(claimsDiverge('Budget is $100', 'Budget is $200')).toBe(true);
  });

  test('hyphen inside an identifier is not misparsed as a unary minus sign', () => {
    expect(claimsDiverge('Deploy uses acme-api-2', 'Deploy uses acme-plugin-2')).toBe(false);
    expect(evaluateStructuralDiscriminator('Deploy uses acme-api-2', 'Deploy uses acme-plugin-2').reason).toBe('structural');
  });
});

describe('Tier A position-anchored comparison and equality operators (symbol)', () => {
  test.each([
    ['spaced > vs <', 'Policy requires retries > 0', 'Policy requires retries < 0'],
    ['>= vs >', 'Policy requires retries >= 0', 'Policy requires retries > 0'],
    ['tight x<y vs x>y', 'Constraint x<y holds', 'Constraint x>y holds'],
    ['tight negative operand', 'Guard x<-1 triggers', 'Guard x>-1 triggers'],
    ['== vs !=', 'Check status == ready', 'Check status != ready'],
    ['=== vs !==', 'Check mode === strict', 'Check mode !== strict'],
    ['position-anchored operator move', 'Retries > 0; failures 0', 'Retries 0; failures > 0'],
    ['swapped operands', 'Require a < b', 'Require b < a'],
    ['parenthesized call expressions', 'Alert when avg(latency) > (budget)', 'Alert if avg(latency) < (budget)'],
    ['unicode >= vs <=', 'Policy requires retries ≥ 0', 'Policy requires retries ≤ 0'],
    ['unicode != vs ==', 'Check status ≠ ready', 'Check status == ready'],
  ])('vetoes %s', (_label, a, b) => {
    const res = evaluateStructuralDiscriminator(a, b);
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('symbol');
  });

  test('spaced vs tight identical operators do not falsely veto', () => {
    expect(extractOperatorTriples('Constraint x < y')).toEqual(extractOperatorTriples('Constraint x<y'));
    expect(structuralDiscriminatorDiverges('Constraint x < y', 'Constraint x<y')).toBe(false);
    expect(structuralDiscriminatorDiverges('Alert when (avg(latency) > budget)', 'Alert if avg(latency) > (budget)')).toBe(false);
    expect(structuralDiscriminatorDiverges('Guard if(x > limit) holds', 'Guard if (x > limit) holds')).toBe(false);
    expect(structuralDiscriminatorDiverges('Alert when (((avg(latency)))) > (((budget)))', 'Alert if avg(latency) > budget')).toBe(false);
  });

  test('arrows and angle-bracket URLs do not falsely trigger symbol veto', () => {
    expect(structuralDiscriminatorDiverges('Status moved draft -> published', 'Status moved draft to published')).toBe(false);
    expect(structuralDiscriminatorDiverges('Pipeline maps a => b', 'Pipeline maps a to b')).toBe(false);
    expect(structuralDiscriminatorDiverges('Backflow a <- b', 'Backflow a from b')).toBe(false);
    expect(structuralDiscriminatorDiverges('Docs at <https://example.invalid/a>', 'Docs at <https://example.invalid/a>')).toBe(false);
  });
});

describe('Tier A narrow technical identifiers (structural)', () => {
  test.each([
    ['hyphenated -api vs -plugin', 'Service calls acme-api', 'Service calls acme-plugin'],
    ['hyphenated -cli vs -sdk', 'Team uses acme-cli', 'Team uses acme-sdk'],
    ['hyphenated -svc vs -worker', 'Job runs billing-svc', 'Job runs billing-worker'],
    ['hyphenated with digit', 'Transcoder uses ffmpeg-7.1', 'Transcoder uses ffmpeg-6.1'],
    ['hyphenated prerelease tag', 'Runtime pinned to v7.1-alpha', 'Runtime pinned to v7.1-beta'],
    ['multi-hyphen service id', 'Routes through acme-auth-svc', 'Routes through acme-edge-svc'],
    ['dotted version', 'Upgraded cluster to v7.1', 'Upgraded cluster to v6.1'],
    ['dotted runtime version', 'Runs on node18.2', 'Runs on node20.1'],
    ['file path', 'Fix lives in src/a.ts', 'Fix lives in src/b.ts'],
    ['code file extension', 'Config lives in app.yaml', 'Config lives in app.toml'],
    ['symbol marker C++ vs C', 'Library written in C++', 'Library written in C'],
    ['symbol marker C# vs C', 'Backend written in C#', 'Backend written in C'],
    ['dot-prefixed tech .NET', 'Service runs on .NET', 'Service runs on rust'],
    ['namespace marker ::', 'Uses std::vec buffer', 'Uses std::map buffer'],
    ['snake_case identifier', 'Calls sync_pages job', 'Calls sync_facts job'],
    ['at-handle / scoped pkg', 'Uses @acme/sdk package', 'Uses @beta/sdk package'],
    ['internal camelCase', 'Endpoint invokes getUser', 'Endpoint invokes getAccount'],
    ['case-sensitive UPPER acronym US vs us', 'We operate in the US market', 'They spoke to us about the market'],
    ['UPPER acronyms AWS vs GCP', 'Cluster runs on AWS', 'Cluster runs on GCP'],
  ])('vetoes %s', (_label, a, b) => {
    const res = evaluateStructuralDiscriminator(a, b);
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('structural');
  });

  test.each([
    ['follow-up', 'Schedule a follow-up meeting', 'Schedule a reminder meeting'],
    ['real-time', 'Dashboard shows real-time metrics', 'Dashboard shows instant metrics'],
    ['co-founder', 'Alice is a co-founder', 'Alice started the company'],
    ['well-known', 'Uses a well-known pattern', 'Uses a familiar pattern'],
    ['up-to-date idiom', 'Docs stay up-to-date', 'Docs stay current'],
    ['day-to-day idiom', 'Handles day-to-day operations', 'Handles daily operations'],
    ['OK ignored acronym', 'Review status is OK', 'Review status is fine'],
    ['AM/PM ignored acronym', 'Standup is at 9 AM', 'Standup is at 9 morning'],
    ['and/or slash prose', 'Supports email and/or phone', 'Supports email or phone'],
    ['either/or slash prose', 'Choose either/or option', 'Choose one option'],
    ['w/ slash prose', 'Ships w/ defaults', 'Ships with defaults'],
    ['n/a slash prose', 'Field is n/a', 'Field is unavailable'],
    ['genuine paraphrase', 'acme ships weekly', 'acme releases every week'],
    ['ALL CAPS paraphrase', 'ACME SHIPS WEEKLY', 'ACME RELEASES EVERY WEEK'],
    ['ALL CAPS vs normal case paraphrase', 'ALICE LIVES IN LISBON', 'Alice lives in Lisbon'],
    ['email case-insensitive paraphrase', 'Send alerts to alice@Example.com', 'Route alerts to alice@example.com'],
    ['C++ case-insensitive paraphrase', 'Service is written in C++', 'Service is built in c++'],
    ['C# case-insensitive paraphrase', 'Service is written in C#', 'Service is built in c#'],
    ['GBEV-3 idiom day-to-day', 'Alice runs day-to-day operations', 'Alice handles daily operations'],
    ['GBEV-3 idiom up-to-date', 'Docs stay up-to-date each week', 'Docs remain current each week'],
    ['sentence-initial hyphenated service capitalization', 'Acme-api handles auth requests', 'The acme-api handles auth requests'],
    ['identical hyphenated casing moved mid-sentence', 'Acme-api handles requests', 'Requests go through Acme-api'],
    ['ALL CAPS vs mixed case with shared acronym', 'BUILD USES AWS API', 'Build uses AWS API'],
    ['prose abbreviations e.g./i.e.', 'Supports formats e.g. csv files', 'Supports formats i.e. csv files'],
    ['missing space after period typo', 'Task done.Next step is review', 'Task done.Later step is review'],
  ])('does NOT falsely veto plain prose: %s', (_label, a, b) => {
    expect(structuralDiscriminatorDiverges(a, b)).toBe(false);
  });

  test.each([
    ['case-only directory path', 'Build reads src/App/Config.ts at startup', 'Build loads src/app/config.ts at startup'],
    ['case-only absolute path', 'Cache lives under /var/Data/Index', 'Cache is stored under /var/data/index'],
    ['case-only code filename', 'Edit Config.ts before deploy', 'Update config.ts before deploy'],
    ['case-only env/snake identifier', 'Worker reads MAX_RETRIES on boot', 'Worker reads max_retries on boot'],
    ['case-only Rust/C++ namespace', 'Handler calls App::User on request', 'Handler invokes app::user on request'],
    ['case-only camelCase vs PascalCase', 'Router invokes getUser first', 'Router calls GetUser first'],
    ['case-only camelCase vs lowercase', 'Payload includes userID field', 'Payload contains userid field'],
    ['case-only HTML fragment identifier', 'Link jumps to #Overview', 'Link points to #overview'],
    ['case-only hyphenated git ref', 'Deploy tracks release-V2 branch', 'Deploy tracks release-v2 branch'],
    ['lowercase dotted config key', 'Set cache.enabled for workers', 'Set cache.disabled for workers'],
    ['GBEV-3 cloud region us-east-1 vs us-west-2', 'Cluster runs in us-east-1 region', 'Cluster runs in us-west-2 region'],
    ['GBEV-3 cipher aes-256-gcm vs aes-128-gcm', 'Storage uses aes-256-gcm encryption', 'Storage uses aes-128-gcm encryption'],
    ['GBEV-3 header x-api-key vs x-auth-token', 'Proxy validates x-api-key header', 'Proxy validates x-auth-token header'],
  ])('preserves case in match keys for case-sensitive paths and code identifiers: %s', (_label, a, b) => {
    const res = evaluateStructuralDiscriminator(a, b);
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('structural');
  });
});

describe('Tier A aligned paired-slot distinguishers (structural)', () => {
  test('catches distinct single-letter and Roman numeral slots', () => {
    const inv = evaluateStructuralDiscriminator('Invoice A is pending', 'Invoice B is pending');
    expect(inv.vetoed).toBe(true);
    expect(inv.reason).toBe('structural');

    const fund = evaluateStructuralDiscriminator('Fund I closed early', 'Fund II closed early');
    expect(fund.vetoed).toBe(true);
    expect(fund.reason).toBe('structural');

    const tier = evaluateStructuralDiscriminator('Customer uses Tier A', 'Customer uses Tier B');
    expect(tier.vetoed).toBe(true);
    expect(tier.reason).toBe('structural');
  });

  test('catches swapped-slot assignments with identical token sets', () => {
    const swapped = evaluateStructuralDiscriminator(
      'Invoice A is paid; Invoice B is unpaid',
      'Invoice B is paid; Invoice A is unpaid',
    );
    expect(swapped.vetoed).toBe(true);
    expect(swapped.reason).toBe('structural');
  });

  test('does NOT false-fire on article "a", pronoun "I", or matching slot paraphrases', () => {
    expect(structuralDiscriminatorDiverges('Alice bought a car', 'Alice purchased a vehicle')).toBe(false);
    expect(structuralDiscriminatorDiverges('Later I called Alice', 'Later I phoned Alice')).toBe(false);
    expect(structuralDiscriminatorDiverges('Invoice A is overdue', 'Overdue status on Invoice A')).toBe(false);
  });
});

describe('Tier A subject-aware mid-sentence proper-noun guard (proper_noun)', () => {
  test.each([
    ['3/5 caps (60%) subject-verb', 'Alice Example lives in Lisbon', 'Alice Example lives in Porto'],
    ['3/4 caps (75%) subject-verb', 'Alice Example prefers Stripe', 'Alice Example prefers Adyen'],
    ['short verb is/in', 'Alice Example is in Lisbon', 'Alice Example is in Porto'],
    ['article subject', 'The office moved to Lisbon', 'The office moved to Porto'],
    ['mid-sentence vendor flip', 'Billing switched to Stripe', 'Billing switched to Adyen'],
    ['possessive proper noun', "Team uses Stripe's billing", "Team uses Adyen's billing"],
  ])('vetoes %s', (_label, a, b) => {
    const res = evaluateStructuralDiscriminator(a, b);
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('proper_noun');
  });

  test('exempts true Title-Case headings while rejecting subject-verb sentences', () => {
    expect(isTitleCaseSentence(tokenizeForVeto('The Office Moved To Lisbon'))).toBe(true);
    expect(isTitleCaseSentence(tokenizeForVeto('Acme Corp Launches New Service'))).toBe(true);
    expect(isTitleCaseSentence(tokenizeForVeto('Acme Corp Launches a New Service'))).toBe(true);

    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example lives in Lisbon'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example prefers Stripe'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example is in Lisbon'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('The office moved to Lisbon'))).toBe(false);

    expect(structuralDiscriminatorDiverges('The Office Moved To Lisbon', 'The Office Moved To Porto')).toBe(false);
    expect(structuralDiscriminatorDiverges('The Office Moved Weekly', 'The office relocated every week')).toBe(false);
  });

  test('does NOT fire on sentence-initial words, possessive-only paraphrases, days/months, or common words', () => {
    expect(structuralDiscriminatorDiverges('Lisbon is warm', 'Porto is warm')).toBe(false);
    expect(structuralDiscriminatorDiverges('Done. Moved quickly', 'Done. Shifted quickly')).toBe(false);
    expect(structuralDiscriminatorDiverges("Team uses Stripe's billing", 'Team uses Stripe billing')).toBe(false);
    expect(structuralDiscriminatorDiverges('Meeting on Monday', 'Meeting on Tuesday')).toBe(false);
    expect(structuralDiscriminatorDiverges('Alice Example approved the contract', 'Alice Example rejected the contract')).toBe(false);
    expect(structuralDiscriminatorDiverges('Alice Example prefers email', 'Alice Example prefers phone')).toBe(false);
  });
});

describe('Tier B pure Fellegi-Sunter corpus-IDF predicate (eval-gated Step 2 math)', () => {
  const mkLookup = (docCount: number, counts: Record<string, number>): CorpusDfLookup => ({
    docCount,
    df: (tok) => counts[tok] ?? 0,
  });

  test('computeIdf follows ln(1 + N / (df + 0.5))', () => {
    expect(computeIdf(0, 100)).toBeCloseTo(Math.log(1 + 100 / 0.5), 10);
    expect(computeIdf(2, 100)).toBeCloseTo(Math.log(1 + 100 / 2.5), 10);
    expect(computeIdf(3, 100)).toBeCloseTo(Math.log(1 + 100 / 3.5), 10);
  });

  test('gates off below minCorpusN (50) even when df = 0', () => {
    const small = mkLookup(49, {});
    expect(idfVetoFires('prefers cardiology', 'prefers neurology', small)).toBe(false);
  });

  test('fires at df <= maxDf (0, 1, 2) and stays silent at df >= maxDf + 1 (3+) when N >= 50', () => {
    const lookup = mkLookup(50, {
      cardiology: 1,
      neurology: 2,
      commonword: 3,
      frequentword: 10,
    });
    expect(evaluateIdfVeto('studied cardiology', 'studied commonword', lookup)).toEqual({
      vetoed: true,
      reason: 'rare_word',
      tokens: ['cardiology'],
    });
    expect(idfVetoFires('studied neurology', 'studied commonword', lookup)).toBe(true);
    expect(idfVetoFires('studied unseenword', 'studied commonword', lookup)).toBe(true);
    expect(idfVetoFires('studied commonword', 'studied frequentword', lookup)).toBe(false);
  });

  test('exempts closed-class English stopwords even at df = 0', () => {
    const empty = mkLookup(100, { ships: 10, weekly: 10 });
    expect(idfVetoFires('ships weekly with them', 'ships weekly without them', empty)).toBe(false);
  });

  test('evaluateDedupVeto only runs Tier B when dfLookup is explicitly passed', () => {
    expect(evaluateDedupVeto('studied cardiology', 'studied neurology').vetoed).toBe(false);
    const res = evaluateDedupVeto('studied cardiology', 'studied neurology', {
      dfLookup: mkLookup(100, { cardiology: 1, neurology: 1 }),
    });
    expect(res.vetoed).toBe(true);
    expect(res.reason).toBe('rare_word');
  });
});

describe('config parsing, cosineVerdict drop_only, and shadow/off modes', () => {
  test('parseDedupVetoMode defaults to on and accepts shadow/off', () => {
    expect(parseDedupVetoMode(null)).toBe('on');
    expect(parseDedupVetoMode('')).toBe('on');
    expect(parseDedupVetoMode('invalid')).toBe('on');
    expect(parseDedupVetoMode('on')).toBe('on');
    expect(parseDedupVetoMode('SHADOW')).toBe('shadow');
    expect(parseDedupVetoMode(' off ')).toBe('off');
  });

  test('cosineVerdict preserves unmodified 5-arg explicit behavior while drop_only protects against silent drops', () => {
    const a = 'Service calls acme-api';
    const b = 'Service calls acme-plugin';
    // Unmodified 5-arg explicit lane (remember same-kind supersession under B1): untouched.
    expect(cosineVerdict('mcp:remember', 0.96, b, a, 0.95)).toBe('duplicate');
    // Explicit drop_only lane under default on: vetoed -> distinct (preserved).
    const seen: string[] = [];
    expect(cosineVerdict('mcp:extract_facts', 0.96, b, a, 0.95, {
      mode: 'drop_only',
      veto: { mode: 'on', onVeto: (v) => seen.push(v.reason ?? '') },
    })).toBe('distinct');
    expect(seen).toEqual(['structural']);
    // Signed number on drop_only lane -> distinct.
    expect(cosineVerdict('mcp:extract_facts', 0.96, 'Temp dropped to -5 C', 'Temp reached 5 C', 0.95, {
      mode: 'drop_only',
      veto: { mode: 'on' },
    })).toBe('distinct');
    // The same words on a drop_only lane -> still duplicate; a rewording is kept (#13216), since no rule tells it from a different fact.
    expect(cosineVerdict('mcp:extract_facts', 0.96, 'acme ships on Fridays', 'Acme ships on “Fridays”.', 0.95, {
      mode: 'drop_only',
      veto: { mode: 'on' },
    })).toBe('duplicate');
    const reworded: string[] = [];
    expect(cosineVerdict('mcp:extract_facts', 0.96, 'acme ships weekly', 'acme releases every week', 0.95, {
      mode: 'drop_only',
      veto: { mode: 'on', onVeto: (v) => reworded.push(v.reason ?? '') },
    })).toBe('distinct');
    expect(reworded).toEqual(['wording']);
    // Shadow mode records without blocking.
    const shadowed: string[] = [];
    expect(cosineVerdict('mcp:extract_facts', 0.96, b, a, 0.95, {
      mode: 'drop_only',
      veto: { mode: 'shadow', onVeto: (v) => shadowed.push(v.reason ?? '') },
    })).toBe('duplicate');
    expect(shadowed).toEqual(['structural']);
    // Off mode skips veto completely.
    expect(cosineVerdict('mcp:extract_facts', 0.96, b, a, 0.95, {
      mode: 'drop_only',
      veto: { mode: 'off' },
    })).toBe('duplicate');
  });

  test('claimsDivergeWithVeto and wouldDedupSamePage honor on/shadow/off', () => {
    const ctx = { source: 'mcp:put_page', sessionId: 's1', visibility: 'world' as const };
    const existing = { source: 'mcp:put_page', source_session: 's1', visibility: 'world' as const, fact: 'Alice Example lives in Lisbon' };
    expect(wouldDedupSamePage(ctx, existing, 0.9, 'Alice Example lives in Porto', { mode: 'on' })).toBe(false);
    expect(wouldDedupSamePage(ctx, existing, 0.9, 'Alice Example lives in Porto', { mode: 'shadow' })).toBe(true);
    expect(wouldDedupSamePage(ctx, existing, 0.9, 'Alice Example lives in Porto', { mode: 'off' })).toBe(true);
    expect(claimsDivergeWithVeto('The office moved to Lisbon', 'The office moved to Porto', { mode: 'on' })).toBe(true);
    expect(claimsDivergeWithVeto('The office moved to Lisbon', 'The office moved to Porto', { mode: 'off' })).toBe(false);
  });
});
