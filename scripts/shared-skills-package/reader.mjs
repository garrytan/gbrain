import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

let stage = 'isolation';
export function dataBlock(reply) {
  assert(reply._meta?.degraded === undefined && reply.structuredContent === undefined);
  const notices = reply._meta?.gbrain_notices ?? [];
  assert(Array.isArray(notices) && notices.length <= 1);
  const data = reply.content.slice();
  if (notices.length) {
    const [notice] = notices;
    assert(!reply.isError && notice.contract_version === 1);
    assert.equal(notice.code, 'grant_blocked_operations');
    assert.equal(notice.kind, 'info');
    assert(typeof notice.why === 'string' && notice.why.length > 0);
    assert.deepEqual(Object.keys(notice).sort(), ['code', 'contract_version', ...(notice.fix ? ['fix'] : []), 'kind', 'why']);
    const lines = ['[gbrain notice grant_blocked_operations kind=info]', `why: ${notice.why}`];
    if (notice.fix) {
      assert.equal(notice.fix.next, 'tell_user_to_run');
      assert.equal(typeof notice.fix.command, 'string');
      lines.push(`fix: ${notice.fix.command}`, `next: ${notice.fix.next}`);
    }
    assert.deepEqual(data.pop(), { type: 'text', text: lines.join('\n') });
  }
  assert.equal(data.length, 1);
  assert.equal(data[0].type, 'text');
  const result = JSON.parse(data[0].text);
  assert(result && typeof result === 'object' && !Array.isArray(result));
  return result;
}

async function check() {
  for (const scope of ['fs.read', 'fs.write', 'child', 'worker']) assert(!process.permission.has(scope));
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { token, url, limited, own, foreign } = JSON.parse(input);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  let sequence = 0;
  async function rpc(method, params, refused = false) {
    const id = method === 'notifications/initialized' ? undefined : ++sequence;
    const response = await fetch(url, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
    });
    assert(response.ok);
    const text = await response.text();
    if (id === undefined) return;
    const frames = response.headers.get('content-type')?.startsWith('text/event-stream')
      ? text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
      : [JSON.parse(text)];
    const answers = frames.filter(frame => frame.id === id);
    assert.equal(answers.length, 1);
    const { jsonrpc, result, error } = answers[0];
    assert.equal(jsonrpc, '2.0');
    if (refused) {
      assert.equal(result, undefined);
      assert([-32602, -32603].includes(error.code));
      assert(/Unknown or unavailable skill resource|Skill resource could not be read/.test(error.message));
      return;
    }
    assert(!error && result);
    return result;
  }
  let noticeShape;
  async function tool(name, args, denied = false) {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.equal(reply.isError === true, denied);
    const payload = dataBlock(reply);
    if (reply.content.length === 2 && !noticeShape) {
      const [data, notice] = reply.content;
      const [metadata] = reply._meta.gbrain_notices;
      assert.throws(() => dataBlock({ content: [data, notice] }));
      assert.throws(() => dataBlock({ ...reply, content: [data, { ...notice, text: notice.text + '!' }] }));
      assert.throws(() => dataBlock({ ...reply, content: [data, data, notice] }));
      assert.throws(() => dataBlock({ ...reply, _meta: { ...reply._meta, degraded: true } }));
      assert.throws(() => dataBlock({ ...reply, _meta: { gbrain_notices: [{ ...metadata, code: 'other' }] } }));
      noticeShape = metadata.fix ? 'why-fix-next' : 'why';
    }
    if (denied) {
      assert(['unknown_operation', 'unknown_tool', 'permission_denied', 'skill_not_found'].includes(payload.code ?? payload.error));
      assert(!('body' in payload || 'files' in payload || 'skills' in payload));
    }
    return payload;
  }
  async function resource(uri) {
    const reply = await rpc('resources/read', { uri });
    assert.equal(reply.contents.length, 1);
    assert.equal(reply.contents[0].uri, uri);
    return reply.contents[0].text;
  }
  stage = 'initialize';
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture-reader', version: '1' } });
  assert.equal(init.serverInfo.name, 'gbrain');
  assert.equal(init.serverInfo.version, '0.60.843.0');
  assert(init.capabilities.tools && init.capabilities.resources);
  assert.equal(init.protocolVersion, '2025-03-26');
  headers['MCP-Protocol-Version'] = init.protocolVersion;
  await rpc('notifications/initialized');
  stage = 'tools';
  const { tools, nextCursor } = await rpc('tools/list', {});
  assert(!nextCursor);
  assert.deepEqual(tools.map(t => t.name).sort(), limited ? ['list_skills'] : ['get_skill', 'list_skills']);
  for (const { name, inputSchema, annotations } of tools) {
    assert.equal(annotations.readOnlyHint, true);
    assert.equal(inputSchema.type, 'object');
    assert.deepEqual(inputSchema.required ?? [], []);
    assert.equal(inputSchema.properties.schema_version.type, 'number');
    const list = name === 'list_skills';
    if (list) assert.equal(inputSchema.properties.limit.type, 'number');
    for (const key of list ? ['cursor', 'source_id'] : ['qualified_id', 'revision']) {
      assert.equal(inputSchema.properties[key].type, 'string');
    }
  }
  const { identity, path, size, sha256, description, triggers } = own;
  const selector = ({ qualified_id, revision }) => ({ schema_version: 2, qualified_id, revision });
  const list = source_id => tool('list_skills', { schema_version: 2, source_id, limit: 50 });
  const verify = catalog => {
    assert.equal(catalog.schema_version, 2);
    assert.equal(catalog.brain_id, identity.brain_id);
    assert(catalog.view_token && !catalog.next_cursor);
    assert.equal(catalog.skills.length, 1);
    const [skill] = catalog.skills;
    const expected = { ...identity, description, triggers: triggers.toSorted(), audience: ['readers'], private: false, mutating: false,
      writes_pages: false, requirements: [], unavailable_requirements: [], usable: true, delivery: 'complete' };
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(skill[key], value, `field ${key}`);
  };
  if (identity.source_id === 'project-b') {
    stage = 'unfiltered list';
    verify(await list());
  }
  stage = 'own scoped list';
  const first = await list(identity.source_id);
  verify(first);
  assert.equal(first.source_status.source_id, identity.source_id);
  assert.equal(first.source_status.source_incarnation, identity.source_incarnation);
  assert.equal(first.source_status.policy_enabled, true);
  if (identity.source_id === 'project-a') {
    stage = 'unfiltered list';
    verify(await list());
  }
  stage = 'foreign list';
  const hidden = await list(foreign.source_id);
  assert.deepEqual(hidden.skills, []);
  assert.equal(hidden.source_status, null);
  stage = 'foreign get';
  await tool('get_skill', selector(foreign), true);
  stage = 'resource list';
  const catalog = JSON.parse(await resource('gbrain://skills'));
  verify(catalog);
  const [{ uri, manifest_uri }] = catalog.skills;
  assert(uri && manifest_uri);
  for (const link of [uri, manifest_uri]) {
    stage = 'foreign resource';
    const foreignLink = link.replace(encodeURIComponent(identity.qualified_id), encodeURIComponent(foreign.qualified_id))
      .replace(identity.revision, foreign.revision);
    assert(foreignLink.includes(encodeURIComponent(foreign.qualified_id)) && foreignLink.includes(foreign.revision));
    await rpc('resources/read', { uri: foreignLink }, true);
  }
  for (const [name, args] of Object.entries({
    get_skill_asset: { qualified_id: identity.qualified_id, revision: identity.revision, path },
    put_skill: { source_id: identity.source_id, source_incarnation: identity.source_incarnation, pack_id: identity.pack_id,
      name: 'blocked', request_id: randomUUID(), expected_revision: null,
      files: [{ path: 'skills/blocked/SKILL.md', content: 'Synthetic test', file_class: 'prose', depends_on: [] }] },
    get_page: { slug: 'sample' }, put_page: { slug: 'sample', content: 'Synthetic test' },
    join_brain: { adapter: 'generic', follow_policy: { approved: true } },
    sync_brain_skills: { installation_id: '00000000-0000-4000-8000-000000000001', enrollment_epoch: 1 },
  })) {
    stage = `denied ${name}`;
    await tool(name, args, true);
  }
  if (limited) {
    stage = 'narrowed previous revision';
    await tool('get_skill', selector(identity), true);
    for (const link of [uri, manifest_uri]) await rpc('resources/read', { uri: link }, true);
    return noticeShape;
  }
  stage = 'exact get';
  const { body, files, schema_version, ...summary } = await tool('get_skill', selector(identity));
  assert.equal(schema_version, 2);
  assert.deepEqual(summary, first.skills[0]);
  assert.deepEqual(files, [{ path, file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', depends_on: [], size, sha256 }]);
  const bytes = Buffer.from(body, 'utf8');
  assert.equal(bytes.toString('utf8'), body);
  assert(!body.includes('\0'));
  assert.equal(bytes.length, size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  stage = 'own resources';
  assert.equal(await resource(uri), body);
  const manifest = JSON.parse(await resource(manifest_uri));
  assert.equal(manifest.files.length, 1);
  const { uri: asset, ...file } = manifest.files[0];
  assert.deepEqual(file, files[0]);
  await rpc('resources/read', { uri: asset }, true);
  stage = 'scoped re-list';
  assert.deepEqual(await list(identity.source_id), first);
  return noticeShape;
}

if (import.meta.main) check().then(shape => console.log(`ok ${shape ?? 'no-notice'}`), error => {
  const line = error.stack?.match(/reader\.mjs:(\d+):/)?.[1];
  const field = error.message.match(/^field [a-z_]+/)?.[0] ?? '';
  console.error(`FAIL ${stage} ${field} line ${line}`);
  process.exitCode = 1;
});
