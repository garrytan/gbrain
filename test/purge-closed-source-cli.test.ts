/**
 * After a restore that leaves a fact undecided, the real command line keeps the source closed and lets its owner open it again.
 *
 * 1. Protects: while a source is closed, an agent on the same machine that connects through `gbrain serve` reads nothing there, and the owner writes and
 *    embeds as before. `gbrain beliefs hidden` and `gbrain doctor` name the source and the way out without a word of what is hidden. The commands
 *    `gbrain beliefs hidden` prints work exactly as printed and open nothing. `gbrain beliefs open` refuses without a terminal and in an agent's, and
 *    opens the source for its owner at one.
 * 2. Fails when: the agent sees a hidden or another word of the source, the owner's own work stops, or a printed command does not do what it says.
 * 3. Real processes with a real backup and a local HTTP server as the embedding provider, on PGLite, and PostgreSQL when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PURGE_MIRROR_FILE } from '../src/core/belief/purge-mirror.ts';
import { cliBrain, NOTES, notePage, type Cli } from './helpers/purge-cli-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example', DIARY = 'notes/garden', FACT = 'Alice keeps the QUARTZTOKEN in a locker.';
/** A printed command as a shell reads it, without `gbrain` itself. */
const argvOf = (command: string) => spawnSync('sh', ['-c', `set -- ${command.replace(/^gbrain /, '')}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1);
/** Answers every embedding request and writes its body to a file. It runs beside the test because the test waits for each command. */
const PROVIDER = `
const [out, port] = process.argv.slice(-2);
const { appendFileSync, writeFileSync } = require('node:fs');
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const body = await req.json();
  appendFileSync(out, JSON.stringify(body) + '\\n');
  const input = [body.input].flat(), size = body.dimensions ?? 1536;
  return Response.json({ object: 'list', model: body.model, usage: { prompt_tokens: 1, total_tokens: 1 }, data: input.map((_, index) => ({ object: 'embedding', index, embedding: body.encoding_format === 'base64' ? Buffer.from(new Float32Array(size).fill(0.1).buffer).toString('base64') : Array(size).fill(0.1) })) });
} });
writeFileSync(port, String(server.port));
`;

for (const kind of testBackends()) {
  describe(`a closed source on the command line (${kind})`, () => {
    test('nothing reaches a model or an agent until the owner opened the source', async () => {
      const brain = await cliBrain(kind), sentTo = join(brain.home, 'sent.jsonl'), portFile = join(brain.home, 'port');
      const provider = spawn(process.execPath, ['-e', PROVIDER, sentTo, portFile], { stdio: 'inherit' });
      try {
        for (const until = Date.now() + 20_000; !existsSync(portFile) && Date.now() < until;) await Bun.sleep(50);
        const sent = () => existsSync(sentTo) ? readFileSync(sentTo, 'utf8') : '';
        const remember = (fact: string) => Number(brain.cli(['remember', fact, '--entity', ALICE, '--provenance', 'test', ...NOTES, '--json']).answer.id);
        brain.put(ALICE, 'Likes tea.');
        const id = remember(FACT);
        expect(id).toBeGreaterThan(0);
        expect(brain.cli(['takes', 'add', ALICE, '--claim', FACT, '--kind', 'fact', '--who', 'brain', '--source-id', 'notes']).exit).toBe(0);
        const restore = await brain.backup();
        const dry = brain.cli(['forget', String(id), '--purge', '--dry-run', ...NOTES, '--json']).answer;
        expect(brain.cli(['forget', String(id), '--purge', '--yes', '--expected-revision', String(dry.expected_revision), '--request-id', crypto.randomUUID(), ...NOTES, '--json']).exit).toBe(19);
        // As an earlier version wrote it: without a checksum, so nothing proves which fact it was.
        const record = join(brain.home, '.gbrain', PURGE_MIRROR_FILE);
        writeFileSync(record, readFileSync(record, 'utf8').split('\n').map(line => { if (!line) return line; const { sum: _, ...rest } = JSON.parse(line); return JSON.stringify(rest); }).join('\n'));
        const back = await restore(), config = join(back.home, '.gbrain', 'config.json');
        if (kind === 'postgres') {
          const refused = back.cli(['delete', 'notes/none', '--purge', '--force', ...NOTES, '--json']).answer;
          expect(back.cli([...(refused.fix.argv as string[]).slice(1), '--apply', '--json']).exit).toBe(19);
        }
        const { embedding_disabled: _, ...rest } = JSON.parse(readFileSync(config, 'utf8'));
        writeFileSync(config, JSON.stringify({ ...rest, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, provider_base_urls: { openai: `http://127.0.0.1:${readFileSync(portFile, 'utf8')}/v1` } }), { mode: 0o600 });
        const cli: Cli = (args, env) => back.cli(args, { OPENAI_API_KEY: 'test-key', ...env });

        const hidden = cli(['beliefs', 'hidden', '--json']);
        expect(hidden.answer.closed_sources).toEqual(['notes']);
        const doctor = cli(['doctor', '--json']);
        expect(doctor.out).toContain('gbrain beliefs open');
        expect(`${hidden.out}${doctor.out}`).not.toContain('QUARTZTOKEN');

        const agent = (name: string, args: Record<string, unknown>) => {
          const lines = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }];
          const ran = spawnSync(process.execPath, ['--no-env-file', resolve('src/cli.ts'), 'serve'], { cwd: back.home, env: { ...brain.env, HOME: back.home, GBRAIN_HOME: back.home, OPENAI_API_KEY: 'test-key', GBRAIN_SOURCE: 'notes' }, input: `${lines.map(l => JSON.stringify(l)).join('\n')}\n`, encoding: 'utf8', timeout: 120_000 });
          return ran.stdout.split('\n').find(l => l.includes('"id":2')) ?? `no answer: ${ran.stderr}`;
        };
        const page = agent('get_page', { slug: ALICE });
        expect(page).toContain('closed after a restore');
        expect(page).not.toMatch(/QUARTZTOKEN|Likes tea|--source|\bpurg/);

        // The owner still writes, and the owner's jobs use the model the owner set up.
        expect(cli(['put', DIARY, ...NOTES, '--content', notePage(DIARY, 'The GARDENWORD grows.')]).exit).toBe(0);
        expect(cli(['embed', '--stale', ...NOTES, '--yes']).exit).toBe(0);
        expect(brain.hasPage(DIARY, 'GARDENWORD', cli)).toBe(true);
        expect(sent()).toContain('GARDENWORD');
        expect(agent('get_page', { slug: DIARY })).toContain('closed after a restore');

        const printed = (text: string) => argvOf(/(gbrain (?:--brain \S+ )?(?:forget|takes) [^\n]*?)(?:, then the command it prints)?$/m.exec(text)![1]!);
        // The take first: deleting the fact also deletes a take that says the same about the same person.
        for (const what of ['takes remove', 'forget']) {
          const ran = cli(printed(cli(['beliefs', 'hidden']).out.split('\n').find(line => line.includes(`gbrain ${what}`))!));
          expect(ran.exit).toBe(0);
          if (what === 'forget') expect(cli(printed(ran.out.split('Without a terminal: ')[1]!)).exit).toBe(19);
          expect(cli(['beliefs', 'hidden', '--json']).answer.closed_sources).toEqual(['notes']);
        }
        /** `gbrain beliefs open` at a terminal of its own, with this answer. */
        const atTerminal = async (env: Record<string, string>) => {
          let screen = '', answered = false;
          const ran = Bun.spawn([process.execPath, '--no-env-file', resolve('src/cli.ts'), 'beliefs', 'open', 'notes'], { cwd: back.home, env: { PATH: process.env.PATH!, HOME: back.home, GBRAIN_HOME: back.home, TERM: 'xterm', ...env },
            terminal: { cols: 200, rows: 50, data(terminal: { write(text: string): unknown }, data: Uint8Array) {
              screen += new TextDecoder().decode(data);
              if (!answered && /to open notes, or anything else/.test(screen)) { answered = true; terminal.write('open\r'); }
            } } } as never);
          return { exit: await ran.exited, screen };
        };
        const refused = [cli(['beliefs', 'open', '--json']), await atTerminal({ GBRAIN_SESSION_AGENT: 'worker', GBRAIN_INTERACTIVE: '1' })];
        expect(refused.map(({ exit }) => exit === 0)).toEqual([false, false]);
        expect(cli(['beliefs', 'hidden', '--json']).answer.closed_sources).toEqual(['notes']);
        const opened = await atTerminal({});
        expect(opened.screen).toContain(`fact ${id} is no longer there`);
        expect(opened.screen).toContain('Source notes is open again.');
        expect(cli(['beliefs', 'hidden', '--json']).answer).toEqual({ closed_sources: [], undecided: [] });
        expect(agent('get_page', { slug: ALICE })).toContain('Likes tea');
      } finally { provider.kill(); await brain.close(); }
    }, 600_000);
  });
}
