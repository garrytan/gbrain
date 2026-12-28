import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/core/persistence/digest.ts';

test('CLI put_skill previews refuse before changing the journal, catalog or files', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-skill-preview-'));
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args], {
      cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { HOME: home, GBRAIN_HOME: home, PATH: process.env.PATH, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1' },
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (args[0] === 'init') {
      expect({ exit, stderr: exit ? stderr : '' }).toEqual({ exit: 0, stderr: '' });
      return JSON.parse(stdout.split('\n').find(line => line.startsWith('{') && line.includes('"success"'))!);
    }
    return { exit, ...JSON.parse(stdout) };
  };
  try {
    const init = await run('init', '--pglite', '--no-embedding', '--non-interactive', '--json');
    const root = init.content.root;
    const manifest = () => readFileSync(join(root, 'skillpack.json'), 'utf8');
    const catalog = () => run('call', 'list_skills', '{"schema_version":2,"source_id":"default"}');
    const journal = async () => (await run('call', 'list_write_requests', '{}')).requests.map((r: { request_id: string }) => r.request_id);
    const before = await catalog();
    const bytes = manifest();
    const receipts = await journal();
    const { source_incarnation, pack_id } = before.skills[0];
    const name = 'example-preview';
    const path = `skills/${name}/SKILL.md`;
    const files = [{ path, content: `---\nname: ${name}\ndescription: Example checklist\n---\nReview the checklist.\n`, file_class: 'prose' }];
    const params = { request_id: randomUUID(), source_id: 'default', source_incarnation, pack_id, name, expected_revision: null, files };
    const json = JSON.stringify(params);
    const deletion = { name: before.skills[0].name, pack_id, source_id: 'default', source_incarnation,
      request_id: randomUUID(), expected_revision: before.skills[0].revision, dry_run: true };
    const proposal = { ...params, dry_run: true, expected_hashes: { [path]: null, 'skillpack.json': sha256(bytes) } };
    const on = JSON.stringify({ ...params, dry_run: true });
    const off = JSON.stringify({ ...params, dry_run: false });
    const flags = ['put-skill', '--name', name, '--source', 'default', '--pack-id', pack_id, '--request-id', params.request_id, '--files', JSON.stringify(files), '--json'];
    for (const args of [
      ['call', '--source', 'default', 'put_skill', on],
      ['call', 'put_skill', json, '--dry-run'],
      ['call', 'put_skill', json, '--dry-run', '--quiet', 'false'],
      ['call', '--dry-run', 'put_skill', json],
      ['call', 'put_skill', '--dry-run', json],
      ['call', 'put_skill', off, '--dry-run=true', '--source=default'],
      ['call', 'put_skill', on, '--dry-run=false'],
      ['call', 'put_skill', json, '--dry_run', 'true'],
      ['call', 'import_skill_proposal', JSON.stringify(proposal)],
      ['call', 'delete_skill', JSON.stringify(deletion)],
      ['delete-skill', '--name', deletion.name, '--pack-id', pack_id, '--expected-revision', deletion.expected_revision,
        '--request-id', deletion.request_id, '--dry-run', '--dry-run=false', '--json'],
      [...flags, '--dry-run'],
      [...flags, '--dry-run', '--quiet', 'false'],
      [...flags, '--dry-run=true', '--dry-run=false'],
    ]) {
      const result = await run(...args);
      expect(result).toMatchObject({ exit: 2, code: 'invalid_params', message: expect.stringContaining('dry_run') });
      expect(result.write_request).toBeUndefined();
    }
    expect(await journal()).toEqual(receipts);
    expect((await catalog()).skills).toEqual(before.skills);
    expect(manifest()).toBe(bytes);
    expect(existsSync(join(root, path))).toBe(false);
    const published = await run('call', 'put_skill', off);
    expect(published).toMatchObject({ exit: 0, state: 'committed', request_id: params.request_id });
    expect(readFileSync(join(root, path), 'utf8')).toBe(files[0].content);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);
