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
 * Pins:
 * 1. All 20 locked GBrain-origin skills touched by #11257 keep their exact
 *    v0.60.781.0 BM25F frontmatter fields and first-4 KB boundBody prefix
 *    byte-for-byte, while preserving non-BM25F trust-posture metadata
 *    (audience: owner, writes_pages/writes_to).
 *    conversation-archive, two-tier-extraction and skill-creator (3) were
 *    re-pinned when their text stopped asking for secret and sensitive-topic
 *    scans; the 315 bundled routing-eval intents rank at least as well
 *    (expected skill first: 234 before, 235 after, none lost).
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
    bm25FmSha256: 'c8924991ddc0f352af86a4ef132e551302f77d6ac47cd4d981505065dca9f4f4',
    boundBodySha256: '638bf8b00387e77c8b64b82f24c73bf7eace71afb9b77c29974472e474249cce',
  },
  'article-enrichment': {
    bm25FmSha256: 'ebb94fbc2825ddfd079c08eecbc1eebdc6e16d3a57f51c4d25de4819e4449292',
    boundBodySha256: '99b4b9ffce76139a60e55b3c2164ec30201ba78e3d425acb28da6d85605f0991',
  },
  'ask-user': {
    bm25FmSha256: '3588888ab6a624a319d7d7126ab82f0942efce71afb171adac7d662b11f7846f',
    boundBodySha256: 'b5614687cf89cff1c6efc339e77cecadf2ec62512a4141762a70d944a7254e26',
  },
  'blog-ingest': {
    bm25FmSha256: '6c27fdb75a1fccac8ec58b9de36dd420198490d1133c784bda0364bac956e8b3',
    boundBodySha256: '0c17797e3f8da3722e543f07af3e6c5c63fb150f8d5061ddd011fd18c82052c4',
  },
  'brain-pdf': {
    bm25FmSha256: 'fe9f8cbe1c55f60a1301d8c92332bf6201b029b4d9b4a86329fddf8dd42d5bcf',
    boundBodySha256: '8ac6b25b5a294fdfab9066dd742e901279ee46091af005d64d864ee662ef4a7c',
  },
  briefing: {
    bm25FmSha256: 'b7f72b4d3f651d1361607582548425ad9d51036afc271b65a2b1a0801129eb74',
    boundBodySha256: '82cdd90f96a195c981834d68a8459af179e5420e7a0c368853dffc80af7ee5d9',
  },
  'bulk-ingestion': {
    bm25FmSha256: 'a40dbe2ed95ae6c71d1825aad9af031a810d6409fbce7662927d68a1028a7db0',
    boundBodySha256: '589e033a97f3561cd26a918fd7e2180324253b2fb3a4b5f2afaa02cdccb866c3',
  },
  'citation-graph-ingest': {
    bm25FmSha256: '4de5c617af416dd220630a3de2aeab279f127072f09b853d17e0cb77a8802277',
    boundBodySha256: '2209b721112c0b97aeae0d0163b9738969388fe68de9400204ccf4dc76b11cfe',
  },
  'cold-start': {
    bm25FmSha256: '4afb5158f78a5b915fff680d0d1dd3e724967ccc1f6b0e09af03cc12b2248893',
    boundBodySha256: '4fc415f981ac1b3c04b800243d1d25f2c84683db487d5408680feed0b379735a',
  },
  'company-brainify': {
    bm25FmSha256: 'ad49645faa7972ab6c9c056cf830eca2aa0ea5f0ec5c4f7bc66522e4ac4cd980',
    boundBodySha256: 'ad7adb9c4252bb24b18f3f832f13b82e09a8113da36c0f2a524e23ff22901b50',
  },
  'conversation-archive': {
    bm25FmSha256: '34bd4c978a03f0c7993e92e0766b29096fdc5d437e0489ac535c3d029137a273',
    boundBodySha256: '289ca256b45d8d46c51ee33393f8dcc2bc72cb27fbd6fea75dfd6e7e20540a10',
  },
  'daily-task-manager': {
    bm25FmSha256: '673230f31a57525e21702d70c90bbb12df9e2a059511572d39bdc6fff72b95a0',
    boundBodySha256: '8d28dd37f6603a2048d5e23bb93487915bf1e0afa677203cffcf90a9ccbb3e25',
  },
  'daily-task-prep': {
    bm25FmSha256: '5b96e316475df2fc16a1726a215a755ca1f8ec9bd029e97cbce91c884480dafc',
    boundBodySha256: '759c71217bbc54d40808a3c74572e4c2d198da07559e5fd7e9d5e63d98ea11fb',
  },
  'fact-check': {
    bm25FmSha256: '63bbe9cfff733ceeefb00fa3157f4ffc2bd11212619bbf85a3926e4e7922411c',
    boundBodySha256: '7e4badaf1789b9442a1401d173497c932701481561161392f2b959481b5ad2d7',
  },
  'meeting-ingestion': {
    bm25FmSha256: 'a9e77807b702a7c282dd8ca525a9c7b5ab624dbdf3dd15d6be0ad54d15c9773c',
    boundBodySha256: 'b484d45f572aeb95c904272fcda586688d84438a56a8e215862de38577679eff',
  },
  'perplexity-research': {
    bm25FmSha256: '2375b3a77c99f80d17cf19c1ebf811ff8990b9aa7216a0c980754f7c05209a7e',
    boundBodySha256: '4b159734f4787cf094b85461c0f6acf64263246da33eb526711cbaf71b527b67',
  },
  'research-compendium': {
    bm25FmSha256: '53023670e3e2e0cebcfb4947268887522a0de2b2cb40c628f74351375bad8e04',
    boundBodySha256: '57252503445b49afdd35e8c227e23ef79a263bb3b9a44b13fbb44dae5819e5ef',
  },
  'two-tier-extraction': {
    bm25FmSha256: '9bcee3626df6b987c8a877e2d1f75aa78a30497655f9077805d82c4faa84bfb4',
    boundBodySha256: '58c49a02c5e664993c9566961982ba00b0a1be2b5148ac4f442d84d9df24bd88',
  },
  'voice-note-ingest': {
    bm25FmSha256: '564914a083097437b596bbca5fdbb3688bc57b3c57b5ac7715ef06dc3eecbe95',
    boundBodySha256: 'fb63f903ea3bff774e8118388eb3e7836ce71006b41d26d409b6586f6f5d0034',
  },
  'webhook-transforms': {
    bm25FmSha256: '22146cb25d2e1f8103496b899e062b6678bef955f79e59b7d0edcfadfcab7938',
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
  bm25FmSha256: '0312ac3d5470588cfb5f290b8e536f534884b2bf30e41863b3c770f6a57f9dfe',
  boundBodySha256: '37f0e1d7a0c932f96f90d00e90301b551ba1ffbbc7a468e7e99f4a9d5a373ee8',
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
