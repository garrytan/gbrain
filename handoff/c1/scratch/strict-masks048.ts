#!/usr/bin/env bun
/**
 * Exact-mask comparator for EMBER-c1-048 evidence.
 *
 * Compares only the approved surfaces, preserves row and array order, and
 * permits values only at the explicit JSON-path allowlists below. MCP JSON
 * embedded in response.content[].text is decoded before it is compared.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Difference = { path: string; kind: "value" | "missing-pglite" | "missing-rust" | "type" | "array-length"; pglite: unknown; rust: unknown };
type Mask = { surface: string; path: string; valueClass: "generated UUID" | "generated ISO-8601 timestamp"; pglite: string; rust: string };

type Surface = { name: string; pglite: Json; rust: Json; allow: ReadonlyMap<string, Mask["valueClass"]> };

const DEFAULT_RAW = "/var/tmp/c1/execution-fd8d0189/raw";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// These lists are intentionally field-specific. Do not replace them with
// key-name, UUID, timestamp, path, port, or arbitrary-string regex masking.
const MCP_GET_ALLOW = new Map<string, Mask["valueClass"]>([
  ["$.response.content[*].text.created_at", "generated ISO-8601 timestamp"],
  ["$.response.content[*].text.updated_at", "generated ISO-8601 timestamp"],
  ["$.response.content[*].text.ingested_at", "generated ISO-8601 timestamp"],
]);
const CLI_REMEMBER_ALLOW = new Map<string, Mask["valueClass"]>([
  ["$.request_id", "generated UUID"],
  ["$.write_request.request_id", "generated UUID"],
  ["$.created_at", "generated ISO-8601 timestamp"],
  ["$.updated_at", "generated ISO-8601 timestamp"],
  ["$.write_request.created_at", "generated ISO-8601 timestamp"],
  ["$.write_request.updated_at", "generated ISO-8601 timestamp"],
]);
const CLI_RECALL_ALLOW = new Map<string, Mask["valueClass"]>([
  ["$.facts[*].created_at", "generated ISO-8601 timestamp"],
]);

function parseFile(path: string): Json {
  return JSON.parse(readFileSync(path, "utf8")) as Json;
}
function isObject(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function pathPattern(path: string): string {
  return path.replace(/\[\d+\]/g, "[*]");
}
function generated(valueClass: Mask["valueClass"], value: unknown): value is string {
  return typeof value === "string" && (valueClass === "generated UUID" ? UUID.test(value) : ISO.test(value));
}

/** Decode only JSON transmitted as an MCP content text part. */
function decodeMcpContentText(value: Json): Json {
  if (Array.isArray(value)) return value.map(decodeMcpContentText);
  if (!isObject(value)) return value;
  const out: Record<string, Json> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "content" && Array.isArray(child)) {
      out[key] = child.map((part) => {
        if (!isObject(part) || typeof part.text !== "string") return decodeMcpContentText(part);
        try {
          return { ...part, text: decodeMcpContentText(JSON.parse(part.text) as Json) };
        } catch {
          return decodeMcpContentText(part);
        }
      });
    } else out[key] = decodeMcpContentText(child);
  }
  return out;
}

function compare(surface: Surface): { masks: Mask[]; differences: Difference[] } {
  // Revision identities retain one bijection across all three dependent fields.
  const tokenMap = new Map<string, string>();
  const reverseMap = new Map<string, string>();
  const masks: Mask[] = [];
  const differences: Difference[] = [];
  const walk = (p: Json, r: Json, path: string): void => {
    if (surface.name.startsWith('mcp get') && /^\$\.response\.content\[\d+\]\.text\.(knowledge_revision|text_projection_revision|revision)$/.test(path)) {
      const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (typeof p === 'string' && typeof r === 'string' && uuid4.test(p) && uuid4.test(r)
        && (!tokenMap.has(p) || tokenMap.get(p) === r) && (!reverseMap.has(r) || reverseMap.get(r) === p)) {
        tokenMap.set(p, r); reverseMap.set(r, p); return;
      }
      differences.push({ path, kind: 'value', pglite: p, rust: r }); return;
    }
    const allowed = surface.allow.get(pathPattern(path));
    if (allowed !== undefined && p !== r) {
      if (generated(allowed, p) && generated(allowed, r)) {
        masks.push({ surface: surface.name, path, valueClass: allowed, pglite: p, rust: r });
        return;
      }
      differences.push({ path, kind: "value", pglite: p, rust: r });
      return;
    }
    if (Array.isArray(p) && Array.isArray(r)) {
      if (p.length !== r.length) differences.push({ path, kind: "array-length", pglite: p.length, rust: r.length });
      for (let i = 0; i < Math.min(p.length, r.length); i++) walk(p[i], r[i], `${path}[${i}]`);
      return;
    }
    if (isObject(p) && isObject(r)) {
      for (const key of Object.keys(p)) {
        if (!(key in r)) differences.push({ path: `${path}.${key}`, kind: "missing-rust", pglite: p[key], rust: undefined });
        else walk(p[key], r[key], `${path}.${key}`);
      }
      for (const key of Object.keys(r)) if (!(key in p)) differences.push({ path: `${path}.${key}`, kind: "missing-pglite", pglite: undefined, rust: r[key] });
      return;
    }
    if (typeof p !== typeof r) differences.push({ path, kind: "type", pglite: p, rust: r });
    else if (p !== r) differences.push({ path, kind: "value", pglite: p, rust: r });
  };
  walk(surface.pglite, surface.rust, "$");
  return { masks, differences };
}

function selectedMcpGetRows(raw: string, engine: "pglite" | "rust"): Json[] {
  const document = parseFile(join(raw, `${engine}-mcp-stdio.json`));
  if (!isObject(document) || !Array.isArray(document.rows)) throw new Error(`${engine}-mcp-stdio.json has no rows array`);
  return document.rows.filter((row) => isObject(row) && row.requested_verb === "get").map(decodeMcpContentText);
}

export function audit(raw = DEFAULT_RAW): { masks: Mask[]; differences: Difference[]; checks: string[] } {
  const pGet = selectedMcpGetRows(raw, "pglite");
  const rGet = selectedMcpGetRows(raw, "rust");
  const surfaces: Surface[] = [];
  if (pGet.length !== rGet.length) {
    return { masks: [], differences: [{ path: "$.mcp_get_rows", kind: "array-length", pglite: pGet.length, rust: rGet.length }], checks: ["MCP get row count"] };
  }
  for (let i = 0; i < pGet.length; i++) surfaces.push({ name: `mcp get row ${i}`, pglite: pGet[i], rust: rGet[i], allow: MCP_GET_ALLOW });
  surfaces.push(
    { name: "cli remember", pglite: parseFile(join(raw, "pglite-cli-remember.stdout")), rust: parseFile(join(raw, "rust-cli-remember.stdout")), allow: CLI_REMEMBER_ALLOW },
    { name: "cli recall", pglite: parseFile(join(raw, "pglite-cli-recall.stdout")), rust: parseFile(join(raw, "rust-cli-recall.stdout")), allow: CLI_RECALL_ALLOW },
  );
  const results = surfaces.map(compare);
  return { masks: results.flatMap((x) => x.masks), differences: results.flatMap((x) => x.differences), checks: surfaces.map((x) => x.name) };
}

function main(): void {
  const rawArg = process.argv.indexOf("--raw");
  const raw = rawArg >= 0 ? process.argv[rawArg + 1] : DEFAULT_RAW;
  if (!raw || raw.startsWith("--")) throw new Error("--raw requires a directory");
  const result = audit(raw);
  process.stdout.write(`${JSON.stringify({ status: result.differences.length === 0 ? "PASS" : "FAIL", ...result }, null, 2)}\n`);
  process.exitCode = result.differences.length === 0 ? 0 : 1;
}
if (import.meta.main) main();
