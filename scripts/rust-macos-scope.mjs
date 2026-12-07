import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export function buildInputs(p) {
  return JSON.stringify([['rust:build', 'prerust:build', 'postrust:build'].map(k => p.scripts?.[k] ?? null),
    ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions']
      .map(k => p[k]?.['@napi-rs/cli'] ?? null)]);
}
export function macosScope(env, api) {
  const full = { rust: true, macos: true };
  if (env.EVENT !== 'pull_request') return full;
  try {
    if (!/^\d+$/.test(env.CHANGED_FILES ?? '') || +env.CHANGED_FILES >= 3000) return full;
    const prefix = `repos/${env.REPO}`;
    const pages = api(`${prefix}/pulls/${env.PR}/files?per_page=100`, true);
    if (!Array.isArray(pages) || pages.some(p => !Array.isArray(p))) return full;
    const files = pages.flat();
    if (files.length !== +env.CHANGED_FILES) return full;
    const paths = files.flatMap(f => [f.filename, ...(f.previous_filename === undefined ? [] : [f.previous_filename])]);
    if (paths.some(p => typeof p !== 'string' || !p || p.includes('\0'))) return full;
    if (files.some(f => f.status === 'renamed' && typeof f.previous_filename !== 'string')) return full;
    const pr = api(`${prefix}/pulls/${env.PR}`);
    const base = pr.base?.sha, head = pr.head?.sha;
    if (![base, head].every(s => /^[0-9a-f]{40}$/.test(s ?? '')) || head !== env.HEAD_SHA) return full;
    const rust = paths.some(p => p.startsWith('rust/'));
    const native = paths.some(p => /^(rust\/|src\/core\/rust-engine(\.ts$|\/)|\.github\/workflows\/rust-engine\.yml$|scripts\/rust-macos-scope\.mjs$)/.test(p));
    if (native) return { rust, macos: true };
    if (!paths.includes('package.json')) return { rust, macos: false };
    const merge = api(`${prefix}/compare/${base}...${head}`).merge_base_commit?.sha;
    if (!/^[0-9a-f]{40}$/.test(merge ?? '')) return full;
    const read = ref => {
      const r = api(`${prefix}/contents/package.json?ref=${ref}`);
      if (r.encoding !== 'base64' || typeof r.content !== 'string') throw new Error('missing package');
      const p = JSON.parse(Buffer.from(r.content, 'base64').toString('utf8'));
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('invalid package');
      return p;
    };
    return { rust, macos: buildInputs(read(merge)) !== buildInputs(read(head)) };
  } catch { return full; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = (path, paginate = false) => JSON.parse(execFileSync('gh', ['api', ...(paginate ? ['--paginate', '--slurp'] : []), path],
    { encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024 }));
  console.log(JSON.stringify(macosScope(process.env, api)));
}
