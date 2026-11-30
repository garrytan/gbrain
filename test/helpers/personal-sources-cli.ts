/**
 * GST-3747 / GST-3002: the keyless repo-less PGLite brain the personal-source serial files share, set up with the
 * documented commands (sources add, access member add, access member source add, access owner set, put, auth create)
 * through src/cli.ts as subprocesses. Each serial file builds its own brain, so the files run in parallel under the
 * serial pool's per-file cap instead of one file carrying every CLI call.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OWNER_MEMBER, PERSONAL_KEYS, PERSONAL_PAGES, personalCliReads, personalPageText, readNames, type PersonalKey } from './personal-sources-fixture.ts';

export const CLI = join(resolve(import.meta.dir, '..', '..'), 'src', 'cli.ts');
export const MEMBERS = ['owner-example', 'pat-example', 'quin-example'] as const;

export interface CliResult { stdout: string; stderr: string; exitCode: number }

export interface PersonalSourcesBrain {
  root: string;
  /** Bearer tokens by name (owner-key, pat-key, quin-key, quin-named); empty unless built with tokens. */
  tokens: Record<string, string>;
  env: () => Record<string, string>;
  cli: (args: string[], stdin?: string) => Promise<CliResult>;
  must: (args: string[], stdin?: string) => Promise<CliResult>;
  /** Every personal-source read path under `--as member`, mapped to the pages it named. */
  previewSeenBy: (member: string) => Promise<Record<string, PersonalKey[]>>;
  cleanup: () => void;
}

export async function personalSourcesBrain(opts: { tokens: boolean }): Promise<PersonalSourcesBrain> {
  const root = mkdtempSync(join(tmpdir(), 'gb-personal-sources-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const tokens: Record<string, string> = {};

  const env = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
    for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'GBRAIN_ENFORCED_MEMBER']) delete out[key];
    return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
  };

  const cli = async (args: string[], stdin?: string): Promise<CliResult> => {
    const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: env(), stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
  };

  const must = async (args: string[], stdin?: string): Promise<CliResult> => {
    const r = await cli(args, stdin);
    if (r.exitCode !== 0) throw new Error(`gbrain ${args.join(' ')} failed (${r.exitCode}):\n${r.stdout}\n${r.stderr}`);
    return r;
  };

  const previewSeenBy = async (member: string): Promise<Record<string, PersonalKey[]>> => {
    const out: Record<string, PersonalKey[]> = {};
    // A read path whose arguments name no page (find) is the same read for every key: it runs once per member.
    const read = new Map<string, Promise<CliResult>>();
    for (const key of PERSONAL_KEYS) {
      for (const [label, args] of personalCliReads(key)) {
        const argv = [...args, '--as', member];
        const id = JSON.stringify(argv);
        if (!read.has(id)) read.set(id, cli(argv));
        const r = await read.get(id)!;
        (out[label] ??= []);
        if (readNames(label, r.stdout, key)) out[label]!.push(key);
      }
    }
    return out;
  };

  try {
    await must(['init', '--pglite', '--no-embedding', '--non-interactive']);
    for (const key of PERSONAL_KEYS) await must(['sources', 'add', PERSONAL_PAGES[key].source]);
    for (const member of MEMBERS) await must(['access', 'member', 'add', member]);
    await must(['access', 'owner', 'set', OWNER_MEMBER]);
    for (const key of PERSONAL_KEYS) {
      const p = PERSONAL_PAGES[key];
      if (p.member) await must(['access', 'member', 'source', 'add', p.member, p.source]);
      await must(['put', p.slug, '--source-id', p.source], personalPageText(key));
    }
    if (opts.tokens) {
      for (const [name, member, sources] of [['owner-key', OWNER_MEMBER, null], ['pat-key', 'pat-example', null], ['quin-key', 'quin-example', null],
        ['quin-named', 'quin-example', `${PERSONAL_PAGES.team.source},${PERSONAL_PAGES.pat.source}`]] as const) {
        const r = await must(['auth', 'create', name, '--member', member, ...(sources ? ['--sources', sources] : [])]);
        const token = /gbrain_[A-Za-z0-9_-]+/.exec(r.stdout + r.stderr)?.[0];
        if (!token) throw new Error(`auth create ${name} printed no token`);
        tokens[name] = token;
      }
    }
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return { root, tokens, env, cli, must, previewSeenBy, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
