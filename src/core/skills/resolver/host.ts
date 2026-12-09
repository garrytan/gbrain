/**
 * Host adapter binding gbrain's runtime identity, paths, and lazy bundled-skill
 * source to @gskills/core. Leaf module: imports no engine, DB, or host-specs
 * statically so src/core/skills/resolver/index.ts stays engine-free.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { dormancyRecorder } from '@gskills/core/dormancy';
import { gbrainStateRoot, type HostPathsData } from '@gskills/core/paths';
import type { HostAdapters, HostRuntimeData } from '@gskills/core/resolver';
import { bundledContentHash } from '@gskills/core/resolver/catalog-files';
import { boundBody, parseSkillDoc } from '@gskills/core/resolver/frontmatter';
import type { SkillRecord, SourceRead } from '@gskills/core/resolver/sources';
import { VERSION } from '../../../version.ts';

declare const GBRAIN_BUILD_COMMIT: string | undefined;

let cachedCommit: string | null | undefined;
let cachedBundledPromise: Promise<SourceRead> | null = null;
let cachedBundledHash: string | undefined;

export function gbrainCommit(): string | null {
  if (cachedCommit !== undefined) return cachedCommit;
  if (typeof GBRAIN_BUILD_COMMIT === 'string' && /^[0-9a-f]{40}$/.test(GBRAIN_BUILD_COMMIT)) {
    cachedCommit = GBRAIN_BUILD_COMMIT;
    return cachedCommit;
  }
  try {
    let d = dirname(new URL(import.meta.url).pathname);
    for (let i = 0; i < 6; i++, d = dirname(d)) {
      const git = join(d, '.git');
      if (!existsSync(git) || !statSync(git).isDirectory()) continue;
      const head = readFileSync(join(git, 'HEAD'), 'utf8').trim();
      if (/^[0-9a-f]{40}$/.test(head)) { cachedCommit = head; return cachedCommit; }
      const ref = /^ref: (.+)$/.exec(head)?.[1];
      if (!ref) { cachedCommit = null; return null; }
      if (existsSync(join(git, ref))) { cachedCommit = readFileSync(join(git, ref), 'utf8').trim(); return cachedCommit; }
      const packed = existsSync(join(git, 'packed-refs')) ? readFileSync(join(git, 'packed-refs'), 'utf8') : '';
      cachedCommit = packed.split('\n').find(l => l.endsWith(` ${ref}`))?.split(' ')[0] ?? null;
      return cachedCommit;
    }
  } catch { /* silent-read-ok: compiled binary or unreadable .git has no commit stamp */ }
  cachedCommit = null;
  return null;
}

const hostProcessEnv = (): NodeJS.ProcessEnv => process.env;

export function resolveGbrainHome(env: NodeJS.ProcessEnv = hostProcessEnv()): string {
  const override = env.GBRAIN_HOME;
  if (override && override.trim()) {
    const trimmed = override.trim();
    if (!isAbsolute(trimmed)) {
      throw new Error(`GBRAIN_HOME must be an absolute path; got: ${trimmed}`);
    }
    if (trimmed.split(/[\\/]/).includes('..')) {
      throw new Error(`GBRAIN_HOME must not contain '..' segments; got: ${trimmed}`);
    }
    return gbrainStateRoot(env, homedir());
  }
  return gbrainStateRoot(env, env.HOME || env.USERPROFILE || homedir());
}

function defaultManagedDir(): string {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (process.platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return '/etc/claude-code';
}

function managedSettingsFiles(dir: string): string[] {
  const dropIns = join(dir, 'managed-settings.d');
  let names: string[] = [];
  try { names = readdirSync(dropIns).filter((n) => n.endsWith('.json')).sort(); } catch { /* silent-read-ok: no managed drop-in directory */ }
  return [join(dir, 'managed-settings.json'), ...names.map((n) => join(dropIns, n))];
}

export interface GbrainRuntimeOpts {
  home?: string;
  env?: NodeJS.ProcessEnv;
  managedDir?: string;
  paths?: Partial<HostPathsData>;
  bundledContentHash?: string;
}

export function gbrainHostPaths(opts: GbrainRuntimeOpts = {}): HostPathsData {
  const env = opts.env ?? hostProcessEnv();
  const userHome = env.HOME || env.USERPROFILE || homedir();
  const stateRoot = opts.home ? resolve(opts.home) : resolveGbrainHome(env);
  const claudeBase = env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, '.claude');
  const codexBase = env.CODEX_HOME?.trim() || join(userHome, '.codex');
  return {
    stateRoot,
    configFile: join(stateRoot, 'config.json'),
    claudeUserSettings: join(claudeBase, 'settings.json'),
    claudeManagedSettings: managedSettingsFiles(opts.managedDir ?? defaultManagedDir()),
    claudeUserSkillsDir: join(claudeBase, 'skills'),
    codexHooksFile: join(codexBase, 'hooks.json'),
    codexConfigFile: join(codexBase, 'config.toml'),
    ...opts.paths,
  };
}

export function gbrainRuntime(opts: GbrainRuntimeOpts = {}): HostRuntimeData {
  const hash = opts.bundledContentHash ?? cachedBundledHash;
  return {
    hostId: 'gbrain',
    hostVersion: VERSION,
    hostCommit: gbrainCommit(),
    rebuildCommandPrefix: ['gbrain'],
    allowedRebuildPrefixes: ['gbrain', 'gskills'],
    paths: gbrainHostPaths(opts),
    ...(hash ? { bundledContentHash: hash } : {}),
  };
}

const cleanText = (s: unknown): string => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const cut = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max));
const MAX_TRIGGER_LEN = 512;
const MAX_TRIGGERS = 256;
const MAX_ID = 160;
const MAX_DESCRIPTION = 8192;
const boundTriggers = (list: readonly string[]): string[] => list.map(t => cut(cleanText(t), MAX_TRIGGER_LEN)).filter(Boolean).slice(0, MAX_TRIGGERS);

function cloneSourceRead(src: SourceRead): SourceRead {
  return {
    ...src,
    skills: src.skills.map(s => ({
      ...s,
      triggers: [...s.triggers],
      routing: [...s.routing],
      ...(s.jobs ? { jobs: s.jobs.map(j => ({ ...j, requires: [...j.requires] })) } : {}),
    })),
    skipped: [...src.skipped],
  };
}

/** gbrain's own bundled skills (owner audience), ids `gbrain:<name>`. Caches immutable read; returns fresh cloned records per caller. */
export async function gbrainBundledSource(): Promise<SourceRead> {
  if (!cachedBundledPromise) {
    cachedBundledPromise = (async () => {
      const b = await import('../bundled.ts');
      const { parseSkillFrontmatter } = await import('../../skill-frontmatter.ts');
      const { oneLineDescription } = await import('../../skill-description.ts');
      const skills: SkillRecord[] = b.bundledSkills('owner').map(s => {
        const text = b.bundledSkillText(s);
        const description = cleanText(oneLineDescription(parseSkillFrontmatter(text)?.raw ?? '', text.replace(/^---\n[\s\S]*?\n---\n?/, '')));
        const doc = parseSkillDoc(text);
        return {
          id: `gbrain:${s.name}`,
          name: s.name,
          description: cut(description, MAX_DESCRIPTION),
          triggers: boundTriggers(b.bundledSkillTriggers(s).map(cleanText)),
          routing: [],
          body: boundBody(text),
          namespace: 'gbrain',
          ...(doc.deprecated ? { deprecated: true, ...(doc.replacedBy ? { replacedBy: cut(doc.replacedBy, MAX_ID) } : {}) } : {}),
          ...(doc.jobs ? { jobs: doc.jobs } : {}),
        };
      });
      cachedBundledHash = bundledContentHash(skills);
      return { kind: 'bundled' as const, skills, skipped: [] };
    })().catch((err) => {
      cachedBundledPromise = null;
      throw err;
    });
  }
  return cloneSourceRead(await cachedBundledPromise);
}

export function gbrainAdapters(extra: Partial<HostAdapters> = {}): HostAdapters {
  return {
    bundledSource: gbrainBundledSource,
    dormancy: dormancyRecorder,
    ...extra,
  };
}
