import { expect, test } from 'bun:test';

function dispatch(args: string[]) {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { run } from './src/cli/commands/trust.ts';
    const completeStartup = async () => { throw Error('startup reached'); };
    try { await run({}, ${JSON.stringify([...args, '--json'])}, { completeStartup }); }
    catch (e) { console.log(e.message); }
  `]);
  return { code: child.exitCode, text: child.stdout.toString() + child.stderr.toString() };
}

for (const args of [['scan', '--dry-run'], ['scan', '--source', 'garden'], ['backfill', '--source', 'garden']]) {
  test('declines unsupported ' + args.join(' '), () => {
    const result = dispatch(args);
    expect(result.text).not.toContain('startup reached');
    expect(result.text).toContain('invalid_params');
    expect(result.code).toBe(2);
  });
}

test('ordinary scans and source-aware reports still request startup', () => {
  expect(dispatch(['scan']).text).toContain('startup reached');
  expect(dispatch(['backfill', '--label-lowerings', '--source', 'garden']).text).toContain('startup reached');
});
