import { describe, expect, test } from 'bun:test';
import { checkOutput, parseReply, request, routes } from '../src/core/gnosis/editor.ts';
import { maxBytes, shape, type Quote } from '../src/core/gnosis/records.ts';
import { attest } from './gnosis/fixtures.ts';
import vectors from '../docs/contracts/gnosis/v1/vectors.json';

const text = vectors.sources.meeting.body;
const origin = { attestation: attest(text), origin_ref: 'source', source_policy_ref: 'private' };
const packet = request('extract', 'fixture', text);
const { payload, ...echo } = packet;
const bytes = Buffer.from(payload.text);

function span(quote: string, relation: Quote['relation']): Quote {
  const start_byte = bytes.indexOf(quote);
  expect(start_byte).toBeGreaterThanOrEqual(0);
  return { start_byte, end_byte: start_byte + Buffer.byteLength(quote), quote, relation };
}

function reply(evidence: Quote[]) {
  return { ...echo, payload: { proposals: [{ key: 'advice', idea_type: 'strategy', title: 'Dusk', claim: evidence[0].quote, evidence }] } };
}

const primary = span('Mark the trail with amber lanterns.', 'primary');

describe('synthetic worker input boundaries', () => {
  test('one shape-valid but mislocated quote fails grounding', () => {
    const good = reply([primary]);
    expect(checkOutput(packet, good, origin).proposals).toHaveLength(1);
    const wrong = reply([{ ...primary, start_byte: 38, end_byte: 73 }]);
    shape('response', wrong);
    expect(() => checkOutput(packet, wrong, origin)).toThrow('invalid_response');
  });

  test('exact eighth span passes, only the ninth fails', () => {
    const references = ['In fog', 'amber lanterns guided', 'six walkers', 'home.', 'In rain', 'hid', 'the turning', 'turning.'];
    const all = [primary, ...references.map((text, i) => span(text, i < 4 ? 'support' : 'contradict'))];
    for (let i = 1; i < all.length; i++) {
      expect(checkOutput(packet, reply([primary, all[i]]), origin).proposals).toHaveLength(1);
    }
    expect(checkOutput(packet, reply(all.slice(0, 8)), origin).proposals?.[0].evidence).toHaveLength(8);
    expect(() => shape('response', reply(all))).toThrow('invalid_record');
    expect(() => checkOutput(packet, reply(all), origin)).toThrow('invalid_response');
  });

  test('wire size counts padding before parsing, duplicate keys and noncanonical values cannot disappear', () => {
    const parse = (raw: string) => parseReply({ raw, actual: routes.extract });
    const json = JSON.stringify(reply([primary]));
    const raw = json + ' '.repeat(maxBytes - Buffer.byteLength(json));
    expect(Buffer.byteLength(raw)).toBe(262144);
    expect(checkOutput(packet, parse(raw), origin).proposals).toHaveLength(1);
    expect(() => parse(raw + ' ')).toThrow('oversize');
    const duplicate = json.replace('"stage":', '"stage":"extract","stage":');
    expect(JSON.parse(duplicate)).toEqual(JSON.parse(json));
    for (const body of [duplicate, '{"k":"\\ud800"}', '{"k":9007199254740992}', '{"\\ud800":1}']) {
      expect(() => parse(body)).toThrow('invalid_json');
    }
  });
});
