/**
 * GST-6068 (GST-6023 PR 3 — Decision E1): Remote / thin-client mode degradation
 * notes on affected locked GBrain-origin skills.
 *
 * Verifies:
 * 1. Zero raw [0, 4096) byte drift on all 11 annotated locked SKILL.md files
 *    (complements test/locked-skills-bm25f-prefix.test.ts BM25F/boundBody pins).
 * 2. Under-4 KB skills (webhook-transforms, daily-task-prep) carry remote-mode
 *    notes exclusively in companion hardening.md with untouched SKILL.md bytes.
 * 3. Larger skills carry remote-mode degradation notes strictly past UTF-8 byte
 *    4,096 of trimmed body (or in companion hardening.md for company-brainify,
 *    keeping company-brainify/SKILL.md < 32,000 B and article-enrichment/SKILL.md < 16,384 B).
 * 4. All 3 synced skill trees (skills/, plugin/skills/, plugin-variants/gbrain-daily/skills/)
 *    stay in parity on every annotated skill file present in each lane.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutLoadSentence } from './helpers/plugin-skill-copy.ts';

const ROOT = join(import.meta.dir, '..');
const SKILLS_DIR = join(ROOT, 'skills');
const BODY_CAP_BYTES = 4096;

const sha256Buf = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

function trimmedBody(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

function bodyAfterFrontmatter(text: string): string {
  const end = text.indexOf('\n---\n', 4);
  return end === -1 ? text : text.slice(end);
}

const PINNED_RAW_4096: Record<string, { len: number; sha256: string }> = {
  'skills/webhook-transforms/SKILL.md': {
    len: 3850,
    sha256: '7627696251236310e7f0f4719d9d6abbe5091cc7ecc668f97b2b49bf648c36ee',
  },
  'skills/daily-task-prep/SKILL.md': {
    len: 2384,
    sha256: '30b97a14d75b52a8b41b3dd2e4f973be3d45891f57911fa576774a2e6654c9fc',
  },
  'skills/brain-pdf/SKILL.md': {
    len: 4096,
    sha256: 'f6c09ab13ccc7bd69b483444008639e01834685a241714faa6db408df00e6673',
  },
  'skills/briefing/SKILL.md': {
    len: 4096,
    sha256: '864b3d6ea547c36c8465944cf76bcb76a0110247e1e691e23a9891e4a626d203',
  },
  'skills/cold-start/SKILL.md': {
    len: 4096,
    sha256: 'efadcd96d0da2a82194a3a423305acc60d0e53e19327599bb0f169074f79abb7',
  },
  'skills/company-brainify/SKILL.md': {
    len: 4096,
    sha256: '09ced71e33673b2c8f92f05340e5f6cb6dcd549cf1dc3813e1b66369a6891ded',
  },
  'skills/conversation-archive/SKILL.md': {
    len: 4096,
    sha256: '240f21926d4c2a6435cbd507d2094687a82d1d20877f3a564ed5c02c6be632b0',
  },
  'skills/research-compendium/SKILL.md': {
    len: 4096,
    sha256: 'ba0cafb3d0730a07d04d594ae7cfd32114489d55a719ec1460b663667d23447d',
  },
  'skills/two-tier-extraction/SKILL.md': {
    len: 4096,
    sha256: '4640e72c461220bf179b55b05b7027b6506a75d1f2f72b09d878065c64d82cd0',
  },
  'skills/voice-note-ingest/SKILL.md': {
    len: 4096,
    sha256: '79763baf8b947b3c80ca24b76437888f5d5e302e433436292b7cb823e8358a89',
  },
  'skills/perplexity-research/SKILL.md': {
    len: 4096,
    sha256: 'be00896abfe35ddecdefd37aa170dab978f21cebf18a58dcdbc29a4d2c90b8b4',
  },
};

const HARDENING_ONLY_REMOTE = ['webhook-transforms', 'daily-task-prep', 'company-brainify'] as const;
const TAIL_REMOTE_SKILLS = [
  'brain-pdf',
  'briefing',
  'cold-start',
  'conversation-archive',
  'research-compendium',
  'two-tier-extraction',
  'voice-note-ingest',
  'perplexity-research',
] as const;
const ALL_ANNOTATED_SLUGS = [...HARDENING_ONLY_REMOTE, ...TAIL_REMOTE_SKILLS] as const;

describe('locked skills remote / thin-client degradation notes (GST-6068 / Decision E1)', () => {
  test('zero raw [0, 4096) byte drift on all 11 annotated locked SKILL.md files', () => {
    for (const [rel, pin] of Object.entries(PINNED_RAW_4096)) {
      const buf = readFileSync(join(ROOT, rel));
      const slice = buf.subarray(0, Math.min(BODY_CAP_BYTES, buf.length));
      expect([rel, slice.length]).toEqual([rel, pin.len]);
      expect([rel, sha256Buf(slice)]).toEqual([rel, pin.sha256]);
    }
  });

  test('under-4 KB locked skills keep SKILL.md byte-identical and carry remote notes only in hardening.md', () => {
    for (const slug of ['webhook-transforms', 'daily-task-prep'] as const) {
      const skillBuf = readFileSync(join(SKILLS_DIR, slug, 'SKILL.md'));
      expect(skillBuf.length).toBeLessThan(BODY_CAP_BYTES);
      expect(skillBuf.toString('utf8')).not.toContain('Remote / Thin-Client Mode');
      const hardText = readFileSync(join(SKILLS_DIR, slug, 'hardening.md'), 'utf8');
      expect(hardText).toContain('## Remote / Thin-Client Mode');
      expect(hardText).toContain('whoami --json');
      expect(hardText).toContain('requires_local_engine');
      expect(hardText).toContain('gbrain://capabilities');
    }
  });

  test('company-brainify keeps SKILL.md under 32,000 B with companion hardening.md; article-enrichment stays under 16,384 B', () => {
    const companySkillPath = join(SKILLS_DIR, 'company-brainify', 'SKILL.md');
    const companyHardPath = join(SKILLS_DIR, 'company-brainify', 'hardening.md');
    const companyText = readFileSync(companySkillPath, 'utf8');
    expect(Buffer.byteLength(companyText, 'utf8')).toBeLessThan(32_000);
    expect(companyText).toContain('[hardening.md](hardening.md)');

    const companyHard = readFileSync(companyHardPath, 'utf8');
    expect(companyHard.trim().length).toBeGreaterThan(200);
    expect(companyHard).toContain('## Remote / Thin-Client Mode');
    expect(companyHard).toContain('gbrain whoami --json');
    expect(companyHard).toContain('requires_local_engine');

    const articleBytes = readFileSync(join(SKILLS_DIR, 'article-enrichment', 'SKILL.md')).length;
    expect(articleBytes).toBeLessThan(16_384);
  });

  test('remaining 8 affected locked skills place remote-mode notes strictly past byte 4,096 of trimmed body', () => {
    for (const slug of TAIL_REMOTE_SKILLS) {
      const skillText = readFileSync(join(SKILLS_DIR, slug, 'SKILL.md'), 'utf8');
      const body = trimmedBody(skillText);
      const idx = body.indexOf('### Remote / Thin-Client Mode');
      expect([slug, idx]).not.toEqual([slug, -1]);
      expect(Buffer.byteLength(body.slice(0, idx), 'utf8')).toBeGreaterThanOrEqual(BODY_CAP_BYTES);
      const tail = body.slice(idx);
      expect(tail).toContain('gbrain whoami --json');
      expect(tail).toContain('requires_local_engine');

      const hardPath = join(SKILLS_DIR, slug, 'hardening.md');
      if (existsSync(hardPath)) {
        const hardText = readFileSync(hardPath, 'utf8');
        expect(hardText).toMatch(/^#{2,3} Remote(?: \/ | )Thin-Client Mode/m);
        expect(hardText).toContain('gbrain whoami --json');
        expect(hardText).toContain('requires_local_engine');
      }
    }
  });

  test('briefing uses $GBRAIN_HOME recall-cursors path past byte 4,096 and documents host-switch caveat', () => {
    const body = trimmedBody(readFileSync(join(SKILLS_DIR, 'briefing', 'SKILL.md'), 'utf8'));
    const hardeningIdx = body.indexOf('## Hardening notes');
    expect(hardeningIdx).toBeGreaterThan(-1);
    const tail = body.slice(hardeningIdx);
    expect(tail).not.toContain('~/.gbrain/recall-cursors/');
    expect(tail).toContain('${GBRAIN_HOME:-$HOME}/.gbrain/recall-cursors/');
    expect(tail).toContain('<root>/.gbrain/recall-cursors/');
    expect(tail).toContain('remove/reset `<root>/.gbrain/recall-cursors/<source>.json`');
  });

  test('security and transport accuracy invariants hold across annotated skills', () => {
    const coldSkill = readFileSync(join(SKILLS_DIR, 'cold-start', 'SKILL.md'), 'utf8');
    const coldHard = readFileSync(join(SKILLS_DIR, 'cold-start', 'hardening.md'), 'utf8');
    expect(coldSkill).toContain('whoami.shared === false');
    expect(coldSkill).toContain('effective destination readers (including unbound tokens/OAuth clients)');
    expect(coldHard).toContain('unbound tokens/OAuth clients');
    const voiceSkill = readFileSync(join(SKILLS_DIR, 'voice-note-ingest', 'SKILL.md'), 'utf8');
    const voiceHard = readFileSync(join(SKILLS_DIR, 'voice-note-ingest', 'hardening.md'), 'utf8');
    expect(voiceSkill).toContain('whoami.shared === false');
    expect(voiceSkill).toContain('unbound tokens/OAuth clients');
    expect(voiceHard).toContain('unbound tokens/OAuth clients');
    const brainPdfSkill = readFileSync(join(SKILLS_DIR, 'brain-pdf', 'SKILL.md'), 'utf8');
    expect(brainPdfSkill).toContain('include_content: true');
    expect(brainPdfSkill).toContain('(source_id, slug)');
    expect(brainPdfSkill).toContain('invalid_frontmatter');
    const convSkill = readFileSync(join(SKILLS_DIR, 'conversation-archive', 'SKILL.md'), 'utf8');
    const convHard = readFileSync(join(SKILLS_DIR, 'conversation-archive', 'hardening.md'), 'utf8');
    expect(convSkill).toContain('gbrain delete <slug> --purge');
    expect(convSkill).toContain('permission_denied');
    expect(convSkill).toContain('trust_tier: "external_untrusted"');
    expect(convSkill).toContain('unbound tokens/OAuth clients');
    expect(convSkill).toContain('whoami.write_source');
    expect(convHard).toContain('whoami.write_source');
    expect(convHard).toContain('unbound tokens/OAuth clients');
    const tteHard = readFileSync(join(SKILLS_DIR, 'two-tier-extraction', 'hardening.md'), 'utf8');
    expect(tteHard).toContain('unbound tokens/OAuth clients');
    expect(tteHard).toContain('visibility: private');
    const webhookHard = readFileSync(join(SKILLS_DIR, 'webhook-transforms', 'hardening.md'), 'utf8');
    expect(webhookHard).toContain('Do **not** deploy `RUNNER.md` unmodified against a thin-client launcher');
    expect(webhookHard).toContain('WEBHOOK_STATE_DIR="$WT_DIR"');
    expect(webhookHard).toContain('1 MiB - 4 KiB');
    const prepHard = readFileSync(join(SKILLS_DIR, 'daily-task-prep', 'hardening.md'), 'utf8');
    expect(prepHard).toContain('open_loops({ group_by: "none", limit: 50 })');
    expect(prepHard).toContain('stale_sources');
    const companyHard = readFileSync(join(SKILLS_DIR, 'company-brainify', 'hardening.md'), 'utf8');
    expect(companyHard).toContain('Never pass `--who` or `--semantic` to `gbrain takes search`');
    const perpSkill = readFileSync(join(SKILLS_DIR, 'perplexity-research', 'SKILL.md'), 'utf8');
    expect(perpSkill).toContain('hosted `gbrain.io` MCP connection');
  });

  test('all 3 synced skill trees match on every annotated skill file present in each lane', () => {
    const trees = [
      join(ROOT, 'plugin', 'skills'),
      join(ROOT, 'plugin-variants', 'gbrain-daily', 'skills'),
    ];
    for (const tree of trees) {
      for (const slug of ALL_ANNOTATED_SLUGS) {
        const dstSkill = join(tree, slug, 'SKILL.md');
        if (existsSync(dstSkill)) {
          const srcText = readFileSync(join(SKILLS_DIR, slug, 'SKILL.md'), 'utf8');
          const dstText = withoutLoadSentence(readFileSync(dstSkill, 'utf8'));
          expect(bodyAfterFrontmatter(dstText)).toBe(bodyAfterFrontmatter(srcText));
        }
        const srcHard = join(SKILLS_DIR, slug, 'hardening.md');
        const dstHard = join(tree, slug, 'hardening.md');
        if (existsSync(srcHard) && existsSync(dstHard)) {
          expect(readFileSync(dstHard, 'utf8')).toBe(readFileSync(srcHard, 'utf8'));
        }
      }
    }
  });
});
