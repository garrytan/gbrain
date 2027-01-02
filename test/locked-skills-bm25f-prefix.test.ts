/**
 * GST-5944 (GSKI-1 / GST-5707 & GST-5762): BM25F routing-prefix invariance guard.
 *
 * The @gskills/core BM25F skill router indexes each skill's BM25F frontmatter
 * fields (name, description, whenToUse, triggers) and the first 4,096 UTF-8
 * bytes of its trimmed Markdown body (boundBody). Rewriting that prefix shifts
 * corpus avgdl/IDF and regresses calibrated routing gates.
 *
 * voice-note-ingest, conversation-archive, webhook-transforms,
 * two-tier-extraction and perplexity-research carry newer pins: what they ask
 * the user, and what they no longer hold back from the user's own models, sits
 * in the prefix on purpose (test/skills-ask-first.test.ts), after the
 * routing-eval intents of every skill ranked no worse than before.
 *
 * The frontmatter pins of all 21 are newer still: shorter descriptions and
 * everyday phrasings among the triggers, measured with gskills' request rows
 * before and after. The body pins did not move with them.
 *
 * Pins:
 * 1. All 20 locked GBrain-origin skills touched by #11257 keep their exact
 *    v0.60.781.0 BM25F frontmatter fields and first-4 KB boundBody prefix
 *    byte-for-byte, while preserving non-BM25F trust-posture metadata
 *    (audience: owner, writes_pages/writes_to).
 * 2. Every one of those 20 skills preserves #11257 eval-loop hardening either
 *    under a "## Hardening notes" section strictly past UTF-8 byte 4,096 of the
 *    trimmed body or in a companion hardening.md explicitly referenced from
 *    SKILL.md (via Markdown link past byte 4,096 or frontmatter hardening_docs
 *    when the calibrated v0.60.781.0 body is shorter than 4,096 bytes).
 * 3. skills/skill-creator/SKILL.md keeps its calibrated BM25F frontmatter and
 *    first-4 KB boundBody prefix intact while carrying its composes: tail
 *    addendum strictly past byte 4,096.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boundBody, parseSkillDoc } from '@gskills/core/resolver/frontmatter';

const SKILLS_DIR = join(import.meta.dir, '..', 'skills');
const BODY_CAP_BYTES = 4096;

interface PinnedBm25Prefix {
  bm25FmSha256: string;
  boundBodySha256: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function bm25FmHash(text: string): string {
  const d = parseSkillDoc(text);
  return sha256(
    JSON.stringify({
      name: d.name,
      description: d.description,
      whenToUse: d.whenToUse,
      triggers: d.triggers,
    }),
  );
}

function trimmedBody(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

const LOCKED_20_V060781: Record<string, PinnedBm25Prefix> = {
  'academic-verify': {
    bm25FmSha256: 'ab1b63b70fad09d5fa889b8a515fa39f3f162332c78de9ad1894259f0ebe1cb6',
    boundBodySha256: '638bf8b00387e77c8b64b82f24c73bf7eace71afb9b77c29974472e474249cce',
  },
  'article-enrichment': {
    bm25FmSha256: '2d37fc130562a90ccd1839df10228e0dfc352525df335fafbd92422dab4f621a',
    boundBodySha256: '99b4b9ffce76139a60e55b3c2164ec30201ba78e3d425acb28da6d85605f0991',
  },
  'ask-user': {
    bm25FmSha256: '22d6387a9e67791ef9419592cacb236c77cdb788bec10baa29ea722dc1420283',
    boundBodySha256: 'b5614687cf89cff1c6efc339e77cecadf2ec62512a4141762a70d944a7254e26',
  },
  'blog-ingest': {
    bm25FmSha256: 'b304820f1715a3fd418e79b1bbc0798bbf4146f5076c888c0953f8d3cdac305f',
    boundBodySha256: '0c17797e3f8da3722e543f07af3e6c5c63fb150f8d5061ddd011fd18c82052c4',
  },
  'brain-pdf': {
    bm25FmSha256: '6b8ea2f7668010f357d5c3db5019bcb6a33b2fc81d8af3af75173fe434cc9512',
    boundBodySha256: '8ac6b25b5a294fdfab9066dd742e901279ee46091af005d64d864ee662ef4a7c',
  },
  briefing: {
    bm25FmSha256: 'fd731556ee95fedf71a5c506f39b7089a2ccbf27cc5e665d7e0517ba2bda2f10',
    boundBodySha256: '82cdd90f96a195c981834d68a8459af179e5420e7a0c368853dffc80af7ee5d9',
  },
  'bulk-ingestion': {
    bm25FmSha256: '7b588e3160404eb45caf5ac60d7a7f4f7b33ad2adc9441260b06d8c7f348cb12',
    boundBodySha256: '589e033a97f3561cd26a918fd7e2180324253b2fb3a4b5f2afaa02cdccb866c3',
  },
  'citation-graph-ingest': {
    bm25FmSha256: 'a3f089fa0d31423e31241cc339066daba9554571337c203b322272fb2da17849',
    boundBodySha256: '2209b721112c0b97aeae0d0163b9738969388fe68de9400204ccf4dc76b11cfe',
  },
  'cold-start': {
    bm25FmSha256: '080d97f228cfaf8984d83e000f80dce1d6a7bd9a76ac11bb5d901cd32b189661',
    boundBodySha256: '4fc415f981ac1b3c04b800243d1d25f2c84683db487d5408680feed0b379735a',
  },
  'company-brainify': {
    bm25FmSha256: '6d09f56605003e71c56afa6457ef9b1a166f318a133444d2f27a8a7ae15c7c0f',
    boundBodySha256: 'ad7adb9c4252bb24b18f3f832f13b82e09a8113da36c0f2a524e23ff22901b50',
  },
  'conversation-archive': {
    bm25FmSha256: '82ebb08e628dd72a8502c3db0c9eaf74947cfa796ed8ed0162db81e440f2703f',
    boundBodySha256: '289ca256b45d8d46c51ee33393f8dcc2bc72cb27fbd6fea75dfd6e7e20540a10',
  },
  'daily-task-manager': {
    bm25FmSha256: 'ecce001e41a6613b9c487826637cfcc9aaa16ed65768561751b9542b4564e763',
    boundBodySha256: '8d28dd37f6603a2048d5e23bb93487915bf1e0afa677203cffcf90a9ccbb3e25',
  },
  'daily-task-prep': {
    bm25FmSha256: '5517f1d18a518e8611997efa16dd582675c71a3137bbf267459e62d72353f2dd',
    boundBodySha256: '759c71217bbc54d40808a3c74572e4c2d198da07559e5fd7e9d5e63d98ea11fb',
  },
  'fact-check': {
    bm25FmSha256: '9b6e24b2fe534bca99dc04452af67c9046e4d90ec2a9f5355703b09336e0de89',
    boundBodySha256: '7e4badaf1789b9442a1401d173497c932701481561161392f2b959481b5ad2d7',
  },
  'meeting-ingestion': {
    bm25FmSha256: 'f8661756a5d956182ecfa30eb5fe7b66ad78e31e67ccd4ed92154c4b1b4e2c8b',
    boundBodySha256: 'b484d45f572aeb95c904272fcda586688d84438a56a8e215862de38577679eff',
  },
  'perplexity-research': {
    bm25FmSha256: '5048b208b3c1d74d1cadfea09a565a6a30a113cdc9936259cbc2550cd0de1bb4',
    boundBodySha256: '4b159734f4787cf094b85461c0f6acf64263246da33eb526711cbaf71b527b67',
  },
  'research-compendium': {
    bm25FmSha256: '4fa4012061e995c7d46b19ea4d8ad345faa785f67aac223c95dafd5a1ccc5494',
    boundBodySha256: '57252503445b49afdd35e8c227e23ef79a263bb3b9a44b13fbb44dae5819e5ef',
  },
  'two-tier-extraction': {
    bm25FmSha256: 'f44488e85325970e65ca43dc377475f8bc4c68713d47d414ce0f3a0ef6812cc9',
    boundBodySha256: '58c49a02c5e664993c9566961982ba00b0a1be2b5148ac4f442d84d9df24bd88',
  },
  'voice-note-ingest': {
    bm25FmSha256: '4c37cad5542fa00977cd93e529076e187abd20237c6a579ad23ec3d24f2ce67a',
    boundBodySha256: 'fb63f903ea3bff774e8118388eb3e7836ce71006b41d26d409b6586f6f5d0034',
  },
  'webhook-transforms': {
    bm25FmSha256: 'd37c921483768ee3f20edc4e295bfa74f71e01dac6406de85a16af87a5e0e343',
    boundBodySha256: '54211e333b0cb9e86b9844d90a2ae3cb85cf58d09bb14e1ae544c2842c5a203d',
  },
};

const OWNER_ONLY_LOCKED = [
  'academic-verify',
  'briefing',
  'cold-start',
  'company-brainify',
  'conversation-archive',
  'daily-task-manager',
  'daily-task-prep',
  'webhook-transforms',
];

const SKILL_CREATOR_PIN: PinnedBm25Prefix = {
  bm25FmSha256: '6532dd5f192ab51bab5d8a7d53d957c08e9476a1679e319bbdcac1a63d4ced74',
  boundBodySha256: 'af2bb7287bf5881389e46781aa613ba03d6cf51c68d0f94c435dc55ddc62be7f',
};

describe('locked skills BM25F routing-prefix invariance (GST-5944)', () => {
  test('pins all 20 locked #11257 skills', () => {
    expect(Object.keys(LOCKED_20_V060781)).toHaveLength(20);
  });

  for (const [slug, expected] of Object.entries(LOCKED_20_V060781)) {
    describe(`skills/${slug}/SKILL.md`, () => {
      const skillPath = join(SKILLS_DIR, slug, 'SKILL.md');
      const hardeningPath = join(SKILLS_DIR, slug, 'hardening.md');

      test('preserves calibrated v0.60.781.0 BM25F frontmatter fields and first-4 KB body prefix', () => {
        const text = readFileSync(skillPath, 'utf8');
        expect(bm25FmHash(text)).toBe(expected.bm25FmSha256);
        expect(sha256(boundBody(text))).toBe(expected.boundBodySha256);
      });

      test('preserves #11257 hardening past byte 4,096 or in a referenced companion hardening.md', () => {
        const text = readFileSync(skillPath, 'utf8');
        const body = trimmedBody(text);
        const hardeningIdx = body.indexOf('## Hardening notes');
        const hasTailHardening =
          hardeningIdx !== -1 && Buffer.byteLength(body.slice(0, hardeningIdx), 'utf8') >= BODY_CAP_BYTES;
        const hasCompanion = existsSync(hardeningPath) && readFileSync(hardeningPath, 'utf8').trim().length > 200;
        expect(hasTailHardening || hasCompanion).toBe(true);
        if (hasCompanion) {
          const tailLink = hasTailHardening && text.includes('](hardening.md)');
          const frontmatterLink = /^hardening_docs:\n(?:\s+-\s+.*\n)*\s+-\s+hardening\.md\b/m.test(text);
          expect(tailLink || frontmatterLink).toBe(true);
        }
      });
    });
  }

  test('preserves #11257 owner-audience and webhook filing-audit posture on locked skills', () => {
    for (const slug of OWNER_ONLY_LOCKED) {
      const text = readFileSync(join(SKILLS_DIR, slug, 'SKILL.md'), 'utf8');
      expect([slug, parseSkillDoc(text).audience]).toEqual([slug, 'owner']);
    }
    const webhook = readFileSync(join(SKILLS_DIR, 'webhook-transforms', 'SKILL.md'), 'utf8');
    expect(webhook).toContain('writes_pages: true');
    expect(webhook).toContain('RUNNER.md');
  });

  test('skills/skill-creator/SKILL.md keeps calibrated BM25F prefix and appends composes: guidance past byte 4,096', () => {
    const text = readFileSync(join(SKILLS_DIR, 'skill-creator', 'SKILL.md'), 'utf8');
    expect(bm25FmHash(text)).toBe(SKILL_CREATOR_PIN.bm25FmSha256);
    expect(sha256(boundBody(text))).toBe(SKILL_CREATOR_PIN.boundBodySha256);
    const body = trimmedBody(text);
    const idx = body.indexOf('## Composable Skills');
    expect(idx).toBeGreaterThan(-1);
    expect(Buffer.byteLength(body.slice(0, idx), 'utf8')).toBeGreaterThanOrEqual(BODY_CAP_BYTES);
  });
});
