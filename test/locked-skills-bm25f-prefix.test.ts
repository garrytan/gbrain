/**
 * GST-5944 (GSKI-1 / GST-5707 & GST-5762): BM25F routing-prefix invariance guard.
 *
 * The @gskills/core BM25F skill router indexes each skill's YAML frontmatter
 * (parseSkillDoc) and the first 4,096 UTF-8 bytes of its trimmed Markdown body
 * (boundBody). Rewriting that prefix shifts corpus avgdl/IDF and regresses
 * calibrated routing gates.
 *
 * Pins:
 * 1. All 20 locked GBrain-origin skills touched by #11257 keep their exact
 *    v0.60.781.0 YAML frontmatter and first-4 KB boundBody prefix byte-for-byte.
 * 2. Every one of those 20 skills preserves #11257 eval-loop hardening either
 *    under a "## Hardening notes" section strictly past UTF-8 byte 4,096 of the
 *    trimmed body or in a companion hardening.md file.
 * 3. skills/skill-creator/SKILL.md keeps its calibrated frontmatter and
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

interface PinnedPrefix {
  fmSha256: string;
  boundBodySha256: string;
  docSha256: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function rawFrontmatter(text: string): string {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  return m ? m[1]! : '';
}

function trimmedBody(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

const LOCKED_20_V060781: Record<string, PinnedPrefix> = {
  'academic-verify': {
    fmSha256: 'ae07ea7bb703acbbfd41c4d254de430d4f097763ea8e7b30d5bf2cb6969f7fdf',
    boundBodySha256: '638bf8b00387e77c8b64b82f24c73bf7eace71afb9b77c29974472e474249cce',
    docSha256: '0bc7dd4669483a5d2670ff588fa9d215ef4d2a44e97ce66fc5f129f0ba1a0622',
  },
  'article-enrichment': {
    fmSha256: '297dd3d3ebe193773058c459bd269522351cb17f8c6cc657e49d9a4557930a9c',
    boundBodySha256: '99b4b9ffce76139a60e55b3c2164ec30201ba78e3d425acb28da6d85605f0991',
    docSha256: 'e0e7b631723414beebe79b6e8f7f4a515a58f14a778c871825c74a00c6164c79',
  },
  'ask-user': {
    fmSha256: '8105b032453ca8791e33da8a3e54bacff67ab4b85674fc4a4f9f490fcfcfc7b9',
    boundBodySha256: 'b5614687cf89cff1c6efc339e77cecadf2ec62512a4141762a70d944a7254e26',
    docSha256: '908284bf8f11596755bae88ad63049598255bcda22d651f3ebcc412316f16a71',
  },
  'blog-ingest': {
    fmSha256: '6d01168192ad2b10af1c297c93750a2f1e8fd0b940f892f270438cfee2176855',
    boundBodySha256: '0c17797e3f8da3722e543f07af3e6c5c63fb150f8d5061ddd011fd18c82052c4',
    docSha256: '72a859c68af9d251d64f7b3ec53abec0cd25bed746198822ed1a56099e5af4e0',
  },
  'brain-pdf': {
    fmSha256: '7c7bc5cce22f8e3d51fc6f7982b8e0a5f02b2d5fa91ca0c98d542b2f79d79e5f',
    boundBodySha256: '8ac6b25b5a294fdfab9066dd742e901279ee46091af005d64d864ee662ef4a7c',
    docSha256: 'cf050402cce9e2f60e054e94444e1821ac7373783c32f2f9a02c2f82dce880d6',
  },
  briefing: {
    fmSha256: '37b69b3c7189903330e25e352e0c22e115881dc1d66179f026861abf6c8da747',
    boundBodySha256: '82cdd90f96a195c981834d68a8459af179e5420e7a0c368853dffc80af7ee5d9',
    docSha256: 'c5e9fb97a5026edb0b1a38989f39c454af573b812447bf4f84fbb95e295f9813',
  },
  'bulk-ingestion': {
    fmSha256: '914264ea5f94036abf2ca284ce960637bd52ecb61a17b87204432b6e9c89e905',
    boundBodySha256: '589e033a97f3561cd26a918fd7e2180324253b2fb3a4b5f2afaa02cdccb866c3',
    docSha256: '13c205e50750e92f60c2c1d458e60c7b0efce5260994f93e1461cbe308383113',
  },
  'citation-graph-ingest': {
    fmSha256: '3de46f8be65f8449a65d1ace9b7d445a584b6360e74a8bc1f3f4570ff744db2e',
    boundBodySha256: '2209b721112c0b97aeae0d0163b9738969388fe68de9400204ccf4dc76b11cfe',
    docSha256: '0a3a6d6ab69808ec56a43eaa230a2a1f8f54f995e7934a03208a24c0e2f29bd0',
  },
  'cold-start': {
    fmSha256: '612f8b75a6d868461a376487c87253cca8d61a00f4827d84ddd2b8d50e4df895',
    boundBodySha256: '4fc415f981ac1b3c04b800243d1d25f2c84683db487d5408680feed0b379735a',
    docSha256: '67d7d921628153c095209f68fec8b2c356f1a8d609733bda4e5ba26009584f8b',
  },
  'company-brainify': {
    fmSha256: '3acb1bae6a2f6746cbe5c426bba055b6b91356c819479e39b5e55ef0a7b5ea6d',
    boundBodySha256: 'ad7adb9c4252bb24b18f3f832f13b82e09a8113da36c0f2a524e23ff22901b50',
    docSha256: 'e65655b932a029c07eabe1e7d795709e9a3a37eb572b7161d735bb620315b1bb',
  },
  'conversation-archive': {
    fmSha256: 'c6dbfd6b653f326c7461c139124f4a92b83dcaf3270778a3922be088b7dfb5ae',
    boundBodySha256: 'fc964324796535a41162df7900f35abff1918c0548f7e60eb401a78458736b48',
    docSha256: 'df168394a0314d21dba394d5f503fec8d15623e01f45f1bff49fc14d2f4bab65',
  },
  'daily-task-manager': {
    fmSha256: '39802e40711ce69cdfd0005cd09253afcf88c4f7a94c300c0d51932dd3939224',
    boundBodySha256: '8d28dd37f6603a2048d5e23bb93487915bf1e0afa677203cffcf90a9ccbb3e25',
    docSha256: '80f4dd1c5ba1dfc7268384b39d11a9af1040171970c3cb6834cd7a868c58b516',
  },
  'daily-task-prep': {
    fmSha256: '78edfbbd2090e97b3b19c7bdae978c38bc5b43813b9193a53fbc2949b742869f',
    boundBodySha256: '759c71217bbc54d40808a3c74572e4c2d198da07559e5fd7e9d5e63d98ea11fb',
    docSha256: '106b3b1935f3a8f01ea03c932c05d7d421a2957e4f85c6b3fcda1e8aafe06a8b',
  },
  'fact-check': {
    fmSha256: 'e3004dfa54d92e5c062ab442cee82764a632731748fe21227a837a4730594fa0',
    boundBodySha256: '7e4badaf1789b9442a1401d173497c932701481561161392f2b959481b5ad2d7',
    docSha256: 'c1e08c83bcc84234887e9bea83c053d19246a90a10d835d5be36f46de576d549',
  },
  'meeting-ingestion': {
    fmSha256: 'c5540c5144ded7815e79b119e0a6ffc641981f2fd35f920965ee9322cc8bc420',
    boundBodySha256: 'b484d45f572aeb95c904272fcda586688d84438a56a8e215862de38577679eff',
    docSha256: '9c0f81ae71b81d2ae2dd316c6bc45317286d4b104047912ef195de429fdf342d',
  },
  'perplexity-research': {
    fmSha256: 'cc96fbdfe4718ed98ad3cc57d0dac10808d36d43d13a56375fd84fa0c026ba76',
    boundBodySha256: '462abea6700d4223935cea707e6ac46984fa99eaef8dcf59954aa2653b2db32a',
    docSha256: 'dce9d217993c74f1af198162a02fdf3b6a3c664dd0473c9ed675d3750c3db82b',
  },
  'research-compendium': {
    fmSha256: '7272a3975465c4919d26116b2fa302b5346409762b5e16be0484f787c4f69882',
    boundBodySha256: '57252503445b49afdd35e8c227e23ef79a263bb3b9a44b13fbb44dae5819e5ef',
    docSha256: 'b1c91a5b209c5aaea4157f4080eefe5e7526ae69b7d35550dd02784f54a1ddfc',
  },
  'two-tier-extraction': {
    fmSha256: '939183cb3bb72394b611addd0e8b962b58225247e1cf228f83c820e1a82611dc',
    boundBodySha256: 'c11488213e341a31faf6e0e48926b3ced0f7669063c4c94f3ddeaf20c6f7dfb5',
    docSha256: 'b8bfb1698d0e32f191b2dd3ba76843554465a54afb5bf73c2e994e90b31fc76e',
  },
  'voice-note-ingest': {
    fmSha256: '8d780b33992520ba4dfa46c2171cdbb5ad4251a1fb10ed8fba3d98d5176c639b',
    boundBodySha256: '0ed3ab8756de0b2caac412a96642a35894e483c3bce0156ab106800cd71d1737',
    docSha256: 'a758e33711dd05c08350f70b562e45c8b9db5a815fed0f09eaff22c3c11712c6',
  },
  'webhook-transforms': {
    fmSha256: '99a2fb465b2328d3751f78bc7cd90039421e9a2b2e7b18b8284d7ef63152845b',
    boundBodySha256: 'fab48bd50bc14d66739e740efa4e7553128e4508ce66c5963df0f039c664648d',
    docSha256: 'cbd489b71bb0fa7d15df99724e76106c4253f36ace21fbfc3e08681463411de8',
  },
};

const SKILL_CREATOR_PIN: PinnedPrefix = {
  fmSha256: '8a45ae9c743ba96b1dd00d9e22526fc7d367295a1fe6675b6e3caaae305116d7',
  boundBodySha256: 'af2bb7287bf5881389e46781aa613ba03d6cf51c68d0f94c435dc55ddc62be7f',
  docSha256: '7d53a70f1b19f0881c83c451270a3292da5da18650306a43543983e16bf63409',
};

describe('locked skills BM25F routing-prefix invariance (GST-5944)', () => {
  test('pins all 20 locked #11257 skills', () => {
    expect(Object.keys(LOCKED_20_V060781)).toHaveLength(20);
  });

  for (const [slug, expected] of Object.entries(LOCKED_20_V060781)) {
    describe(`skills/${slug}/SKILL.md`, () => {
      const skillPath = join(SKILLS_DIR, slug, 'SKILL.md');
      const hardeningPath = join(SKILLS_DIR, slug, 'hardening.md');

      test('preserves calibrated v0.60.781.0 frontmatter and first-4 KB BM25F body prefix', () => {
        const text = readFileSync(skillPath, 'utf8');
        expect(sha256(rawFrontmatter(text))).toBe(expected.fmSha256);
        expect(sha256(boundBody(text))).toBe(expected.boundBodySha256);
        expect(sha256(JSON.stringify(parseSkillDoc(text)))).toBe(expected.docSha256);
      });

      test('preserves #11257 hardening strictly past byte 4,096 or in companion hardening.md', () => {
        const text = readFileSync(skillPath, 'utf8');
        const body = trimmedBody(text);
        const hardeningIdx = body.indexOf('## Hardening notes');
        const hasTailHardening =
          hardeningIdx !== -1 && Buffer.byteLength(body.slice(0, hardeningIdx), 'utf8') >= BODY_CAP_BYTES;
        const hasCompanion = existsSync(hardeningPath) && readFileSync(hardeningPath, 'utf8').trim().length > 200;
        expect(hasTailHardening || hasCompanion).toBe(true);
      });
    });
  }

  test('skills/skill-creator/SKILL.md keeps calibrated BM25F prefix and appends composes: guidance past byte 4,096', () => {
    const text = readFileSync(join(SKILLS_DIR, 'skill-creator', 'SKILL.md'), 'utf8');
    expect(sha256(rawFrontmatter(text))).toBe(SKILL_CREATOR_PIN.fmSha256);
    expect(sha256(boundBody(text))).toBe(SKILL_CREATOR_PIN.boundBodySha256);
    expect(sha256(JSON.stringify(parseSkillDoc(text)))).toBe(SKILL_CREATOR_PIN.docSha256);
    const body = trimmedBody(text);
    const idx = body.indexOf('## Composable Skills');
    expect(idx).toBeGreaterThan(-1);
    expect(Buffer.byteLength(body.slice(0, idx), 'utf8')).toBeGreaterThanOrEqual(BODY_CAP_BYTES);
  });
});
