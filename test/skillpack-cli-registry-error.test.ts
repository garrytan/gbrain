/**
 * #9066: `gbrain skillpack search` and `info` must report HTTP 404 registry
 * errors cleanly (never bubbling up as `internal_error` / `gbrain doctor`).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function runCli(args: string[], home: string): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, GBRAIN_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { status: await proc.exited, stdout, stderr };
}

describe('#9066: skillpack CLI handles HTTP 404 registry cleanly', () => {
  test('search and info against a local 404 server exit cleanly without internal_error', async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response('Not Found', { status: 404 });
      },
    });
    const home = mkdtempSync(join(tmpdir(), 'gbrain-sp-9066-'));
    try {
      const url = `http://127.0.0.1:${server.port}/registry.json`;
      for (const subcmd of [['search', '--url', url], ['info', 'demo-pack', '--url', url]]) {
        const res = await runCli(['skillpack', ...subcmd], home);
        expect(res.status).toBe(2);
        const combined = res.stdout + res.stderr;
        expect(combined).toContain('404');
        expect(combined).not.toContain('internal_error');
        expect(combined).not.toContain('First-run installs require network');
        expect(combined).not.toContain('gbrain doctor');
      }

      const jsonRes = await runCli(['skillpack', 'search', '--url', url, '--json'], home);
      expect(jsonRes.status).toBe(2);
      const payload = JSON.parse(jsonRes.stdout);
      expect(payload.ok).toBe(false);
      expect(payload.error).toBe('registry_not_found');

      const signed = new URL(`http://127.0.0.1:${server.port}/private/registry.json`);
      signed.username = 'private-reader';
      signed.password = 'secret-pass-value';
      signed.searchParams.set('sig', 'signed-token-xyz');
      signed.hash = 'frag-secret';
      const signedTextRes = await runCli(['skillpack', 'search', '--url', signed.toString()], home);
      expect(signedTextRes.status).toBe(2);
      const textOut = signedTextRes.stdout + signedTextRes.stderr;
      expect(textOut).toContain(`http://127.0.0.1:${server.port}/private/registry.json`);
      expect(textOut).not.toContain('private-reader');
      expect(textOut).not.toContain('secret-pass-value');
      expect(textOut).not.toContain('signed-token-xyz');
      expect(textOut).not.toContain('frag-secret');

      const signedJsonRes = await runCli(['skillpack', 'search', '--url', signed.toString(), '--json'], home);
      expect(signedJsonRes.status).toBe(2);
      const signedPayload = JSON.parse(signedJsonRes.stdout);
      expect(signedPayload.registry_url).toBe(`http://127.0.0.1:${server.port}/private/registry.json`);
      expect(signedJsonRes.stdout).not.toContain('secret-pass-value');
      expect(signedJsonRes.stdout).not.toContain('signed-token-xyz');
      expect(signedJsonRes.stdout).not.toContain('frag-secret');

      // skillpack registry --url <url> --json must emit ONLY one valid JSON document on stdout (no plain-text prefix).
      const regJsonRes = await runCli(['skillpack', 'registry', '--url', signed.toString(), '--json'], home);
      expect(regJsonRes.status).toBe(2);
      const regPayload = JSON.parse(regJsonRes.stdout);
      expect(regPayload.ok).toBe(false);
      expect(regPayload.error).toBe('registry_not_found');
      expect(regPayload.registry_url).toBe(`http://127.0.0.1:${server.port}/private/registry.json`);
      expect(regJsonRes.stdout).not.toContain('secret-pass-value');
      expect(regJsonRes.stdout).not.toContain('signed-token-xyz');
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
