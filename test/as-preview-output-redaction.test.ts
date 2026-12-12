/**
 * A retrieval op's `localVerbatim` keys (the saved facts of memory_recall, context_pack and delta) stay raw only for the
 * trusted local CLI. withOutputRedaction decided that on the bare transport flag, so a local `--as <member>` preview
 * (transport flag false, member read policy on) got the raw text a remote member's key never gets. These rows drive the
 * registration wrapper directly because every shipped handler also redacts its own facts, so the wrapper is the one
 * place left that depended on the flag.
 *
 * Controls: the member's key (redacted), the trusted local CLI (raw, byte-identical), an unmarked context (redacted),
 * and a preview reached through the caller-access record rather than the context field.
 */
import { describe, expect, test } from 'bun:test';
import { withOutputRedaction } from '../src/core/search/output-redaction.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const secret = ['gh', 'p_'].join('') + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const MARK = '<REDACTED:github_token>';
const ctx = (c: Record<string, unknown>) => c as unknown as OperationContext;
const handler = async () => ({ facts: [{ fact: secret }], text: secret });
const wrapped = withOutputRedaction({ handler, outputRedaction: { retrieval: { localVerbatim: ['facts'] } } });
const REDACTED = { facts: [{ fact: MARK }], text: MARK };

describe('withOutputRedaction localVerbatim follows the reader, not the transport flag', () => {
  test('a --as preview gets the facts redacted, as the member key does; the trusted local caller keeps them raw', async () => {
    const seen = {
      remoteMember: await wrapped(ctx({ remote: true }), {}),
      asPreview: await wrapped(ctx({ remote: false, applyRemoteReadPolicy: true }), {}),
      local: await wrapped(ctx({ remote: false }), {}),
    };
    expect(seen).toEqual({ remoteMember: REDACTED, asPreview: REDACTED, local: { facts: [{ fact: secret }], text: MARK } });
  });

  test('a preview marked only on the caller-access record is redacted too; an unmarked context stays redacted', async () => {
    expect(await withCallerAccess({ applyRemoteReadPolicy: true }, () => wrapped(ctx({ remote: false }), {}))).toEqual(REDACTED);
    expect(await wrapped(ctx({ remote: undefined }), {})).toEqual(REDACTED);
  });
});
