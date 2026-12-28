/**
 * Contract validators & deterministic embedding generators for the
 * OpenAI-compatible /v1/embeddings HTTP digital twin.
 */

import { createHash } from 'node:crypto';

export interface OpenAIEmbedViolation {
  rule: string;
  detail: string;
}

export interface ParsedEmbedRequest {
  model: string;
  inputs: string[];
  dimensions?: number;
}

export function validateEmbedRequest(
  headers: Headers,
  rawBody: string,
): { violations: OpenAIEmbedViolation[]; parsed: ParsedEmbedRequest | null } {
  const violations: OpenAIEmbedViolation[] = [];
  const ct = (headers.get('content-type') ?? '').toLowerCase();
  if (!ct.includes('application/json')) {
    violations.push({ rule: 'openai_json_content_type', detail: `Expected application/json, got "${ct}"` });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    violations.push({ rule: 'openai_valid_json', detail: 'Request body is not valid JSON' });
    return { violations, parsed: null };
  }
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : '';
  if (!model) {
    violations.push({ rule: 'openai_missing_model', detail: 'Missing required field "model"' });
  }
  let inputs: string[] = [];
  if (typeof body.input === 'string') {
    inputs = [body.input];
  } else if (Array.isArray(body.input) && body.input.every((x) => typeof x === 'string')) {
    inputs = body.input as string[];
  } else {
    violations.push({ rule: 'openai_invalid_input', detail: 'Field "input" must be string or string[]' });
  }
  const dimensions = typeof body.dimensions === 'number' && Number.isInteger(body.dimensions) && body.dimensions > 0
    ? body.dimensions
    : undefined;
  return { violations, parsed: violations.length === 0 ? { model, inputs, dimensions } : null };
}

/** Deterministic L2-normalized embedding vector derived from SHA-256(text). */
export function deterministicVector(text: string, dims: number): number[] {
  const vec = new Array<number>(dims);
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const h = createHash('sha256').update(`${text}#${i >> 3}`).digest();
    const byte = h[i & 7]! / 255 - 0.5;
    vec[i] = byte;
    normSq += byte * byte;
  }
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}
