export type EpisodeReportErrorCode =
  | 'invalid_junit'
  | 'malformed_junit'
  | 'truncated_junit'
  | 'incomplete_junit'
  | 'oversized_junit'
  | 'unsupported_format'
  | 'unsupported_xml_dtd'
  | 'unsupported_marker'
  | 'invalid_scope'
  | 'invalid_dictionary'
  | 'invalid_job'
  | 'scope_mismatch'
  | 'unmapped_token'
  | 'unit_mismatch'
  | 'oversized_event';

export class EpisodeReportError extends Error {
  readonly code: EpisodeReportErrorCode;

  constructor(code: EpisodeReportErrorCode, message: string) {
    super(message);
    this.name = 'EpisodeReportError';
    this.code = code;
  }
}

export type JUnitCaseOutcome = 'passed' | 'failed' | 'error' | 'skipped';

export interface ParsedJUnitCase {
  index: number;
  describeNames: string[];
  fileSuiteName: string | null;
  classname: string;
  name: string;
  outcome: JUnitCaseOutcome;
  todo: boolean;
  durationMs?: number;
  assertions?: number;
}

export interface ParsedJUnitReport {
  totalTests: number;
  totalFailures: number;
  totalErrors: number;
  totalSkipped: number;
  durationMs?: number;
  cases: ParsedJUnitCase[];
}

const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_XML_DEPTH = 64;
const NON_NEG_INT_RE = /^\d+$/;
const NON_NEG_NUM_RE = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

const ALLOWED_CHILDREN: Record<string, ReadonlySet<string>> = {
  testsuites: new Set(['testsuite']),
  testsuite: new Set(['testsuite', 'testcase', 'properties', 'system-out', 'system-err']),
  testcase: new Set(['failure', 'error', 'skipped', 'properties', 'system-out', 'system-err']),
  properties: new Set(['property']),
};

const LEAF_ELEMENTS = new Set(['failure', 'error', 'skipped', 'system-out', 'system-err', 'property']);

interface SuiteFrame {
  tag: 'testsuites' | 'testsuite';
  name: string;
  file?: string;
  declaredTests?: number;
  declaredFailures?: number;
  declaredErrors?: number;
  declaredSkipped?: number;
  actualTests: number;
  actualFailures: number;
  actualErrors: number;
  actualSkipped: number;
}

interface CaseFrame {
  tag: 'testcase';
  index: number;
  describeNames: string[];
  fileSuiteName: string | null;
  classname: string;
  name: string;
  durationMs?: number;
  assertions?: number;
  hasFailure: boolean;
  hasError: boolean;
  hasSkipped: boolean;
  todo: boolean;
}

interface OtherFrame {
  tag: string;
}

type StackFrame = SuiteFrame | CaseFrame | OtherFrame;

interface ParserState {
  stack: StackFrame[];
  cases: ParsedJUnitCase[];
  seenRoot: boolean;
  closedRoot: boolean;
  rootDurationMs?: number;
  rootTotals?: SuiteFrame;
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isNameStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isNameChar(code: number): boolean {
  return isNameStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2e || code === 0x3a;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi === -1 || semi === amp + 1 || semi - amp > 16) {
      throw new EpisodeReportError('malformed_junit', 'malformed XML character entity in attribute');
    }
    const entity = raw.slice(amp + 1, semi);
    if (entity[0] === '#') {
      let cp: number;
      if (entity[1] === 'x' || entity[1] === 'X') {
        if (!/^[0-9a-fA-F]+$/.test(entity.slice(2))) {
          throw new EpisodeReportError('malformed_junit', 'invalid hex character reference in attribute');
        }
        cp = Number.parseInt(entity.slice(2), 16);
      } else {
        if (!/^[0-9]+$/.test(entity.slice(1))) {
          throw new EpisodeReportError('malformed_junit', 'invalid decimal character reference in attribute');
        }
        cp = Number.parseInt(entity.slice(1), 10);
      }
      if (!Number.isFinite(cp) || cp < 0x09 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new EpisodeReportError('malformed_junit', 'out-of-range XML character reference');
      }
      out += String.fromCodePoint(cp);
    } else {
      const mapped = Object.hasOwn(NAMED_ENTITIES, entity) ? NAMED_ENTITIES[entity] : undefined;
      if (mapped === undefined) {
        throw new EpisodeReportError('malformed_junit', 'unsupported XML named entity in attribute');
      }
      out += mapped;
    }
    i = semi + 1;
  }
  return out;
}

function parseNonNegInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!NON_NEG_INT_RE.test(raw)) {
    throw new EpisodeReportError('malformed_junit', `invalid non-negative integer attribute: ${label}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new EpisodeReportError('malformed_junit', `integer attribute out of safe range: ${label}`);
  }
  return n;
}

function parseDurationMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!NON_NEG_NUM_RE.test(raw)) {
    throw new EpisodeReportError('malformed_junit', 'invalid non-negative duration attribute');
  }
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec < 0) {
    throw new EpisodeReportError('malformed_junit', 'non-finite or negative duration attribute');
  }
  const ms = Math.round(sec * 1000);
  if (!Number.isSafeInteger(ms)) {
    throw new EpisodeReportError('malformed_junit', 'duration exceeds safe integer millisecond range');
  }
  return ms;
}

function looksLikeTap(trimmed: string): boolean {
  if (trimmed.startsWith('<')) return false;
  if (/^TAP version \d+/i.test(trimmed)) return true;
  if (/^1\.\.\d+\b/.test(trimmed)) return true;
  if (/^(?:not )?ok(?: \d+)?\b/.test(trimmed)) return true;
  return false;
}

function verifySuiteCounts(frame: SuiteFrame, isRoot: boolean): void {
  if (isRoot && frame.declaredTests === undefined) {
    throw new EpisodeReportError('incomplete_junit', 'JUnit root <testsuites> is missing required tests count');
  }
  if (frame.declaredTests !== undefined && frame.declaredTests !== frame.actualTests) {
    throw new EpisodeReportError(
      'incomplete_junit',
      `JUnit ${frame.tag} tests count mismatch: declared ${frame.declaredTests}, observed ${frame.actualTests}`,
    );
  }
  if (frame.declaredSkipped !== undefined && frame.declaredSkipped !== frame.actualSkipped) {
    throw new EpisodeReportError(
      'incomplete_junit',
      `JUnit ${frame.tag} skipped count mismatch: declared ${frame.declaredSkipped}, observed ${frame.actualSkipped}`,
    );
  }
  if (frame.declaredErrors !== undefined) {
    if (frame.declaredErrors !== frame.actualErrors) {
      throw new EpisodeReportError(
        'incomplete_junit',
        `JUnit ${frame.tag} errors count mismatch: declared ${frame.declaredErrors}, observed ${frame.actualErrors}`,
      );
    }
    if (frame.declaredFailures !== undefined && frame.declaredFailures !== frame.actualFailures) {
      throw new EpisodeReportError(
        'incomplete_junit',
        `JUnit ${frame.tag} failures count mismatch: declared ${frame.declaredFailures}, observed ${frame.actualFailures}`,
      );
    }
  } else {
    const combined = frame.actualFailures + frame.actualErrors;
    if (frame.declaredFailures !== undefined && frame.declaredFailures !== combined) {
      throw new EpisodeReportError(
        'incomplete_junit',
        `JUnit ${frame.tag} failures count mismatch: declared ${frame.declaredFailures}, observed ${combined}`,
      );
    }
    if (isRoot && frame.declaredFailures === undefined && combined > 0) {
      throw new EpisodeReportError('incomplete_junit', 'JUnit root omits failures/errors count despite failed cases');
    }
  }
}

function parseAttributes(
  xml: string,
  start: number,
): { attrs: Record<string, string>; nextPos: number; selfClosing: boolean } {
  const len = xml.length;
  let pos = start;
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;

  while (pos < len) {
    const wsStart = pos;
    while (pos < len && isSpace(xml.charCodeAt(pos))) pos++;
    if (pos >= len) {
      throw new EpisodeReportError('truncated_junit', 'JUnit XML truncated inside opening tag');
    }
    const ch = xml[pos];
    if (ch === '>') return { attrs, nextPos: pos + 1, selfClosing: false };
    if (ch === '/' && xml[pos + 1] === '>') return { attrs, nextPos: pos + 2, selfClosing: true };
    if (pos === wsStart) {
      throw new EpisodeReportError('malformed_junit', `missing whitespace between attributes near offset ${pos}`);
    }
    const nameStart = pos;
    if (!isNameStart(xml.charCodeAt(pos))) {
      throw new EpisodeReportError('malformed_junit', `invalid attribute name near offset ${pos}`);
    }
    pos++;
    while (pos < len && isNameChar(xml.charCodeAt(pos))) pos++;
    const attrName = xml.slice(nameStart, pos);
    if (attrName in attrs) {
      throw new EpisodeReportError('malformed_junit', `duplicate attribute on element near offset ${nameStart}`);
    }
    while (pos < len && isSpace(xml.charCodeAt(pos))) pos++;
    if (xml[pos] !== '=') {
      throw new EpisodeReportError('malformed_junit', `expected "=" after attribute name near offset ${pos}`);
    }
    pos++;
    while (pos < len && isSpace(xml.charCodeAt(pos))) pos++;
    const quote = xml[pos];
    if (quote !== '"' && quote !== "'") {
      throw new EpisodeReportError('malformed_junit', `expected quoted attribute value near offset ${pos}`);
    }
    pos++;
    const valStart = pos;
    while (pos < len && xml[pos] !== quote) {
      if (xml[pos] === '<') {
        throw new EpisodeReportError('malformed_junit', `unescaped "<" in attribute value near offset ${pos}`);
      }
      pos++;
    }
    if (pos >= len) {
      throw new EpisodeReportError('truncated_junit', 'JUnit XML truncated inside attribute value');
    }
    attrs[attrName] = decodeXmlEntities(xml.slice(valStart, pos));
    pos++;
  }

  throw new EpisodeReportError('truncated_junit', 'JUnit XML truncated before tag end');
}

function finalizeCase(frame: CaseFrame, state: ParserState): void {
  if (frame.hasSkipped && (frame.hasFailure || frame.hasError)) {
    throw new EpisodeReportError('malformed_junit', 'JUnit testcase mixes skipped with failure or error');
  }
  if (frame.hasFailure && frame.hasError) {
    throw new EpisodeReportError('malformed_junit', 'JUnit testcase mixes failure and error markers');
  }
  const outcome: JUnitCaseOutcome = frame.hasError
    ? 'error'
    : frame.hasFailure
      ? 'failed'
      : frame.hasSkipped
        ? 'skipped'
        : 'passed';

  const parent = state.stack[state.stack.length - 1];
  if (!parent || (parent.tag !== 'testsuite' && parent.tag !== 'testsuites')) {
    throw new EpisodeReportError('malformed_junit', 'JUnit testcase missing enclosing testsuite');
  }
  const suiteParent = parent as SuiteFrame;
  suiteParent.actualTests += 1;
  if (outcome === 'failed') suiteParent.actualFailures += 1;
  else if (outcome === 'error') suiteParent.actualErrors += 1;
  else if (outcome === 'skipped') suiteParent.actualSkipped += 1;

  state.cases.push({
    index: frame.index,
    describeNames: frame.describeNames,
    fileSuiteName: frame.fileSuiteName,
    classname: frame.classname,
    name: frame.name,
    outcome,
    todo: outcome === 'skipped' && frame.todo,
    ...(frame.durationMs !== undefined ? { durationMs: frame.durationMs } : {}),
    ...(frame.assertions !== undefined ? { assertions: frame.assertions } : {}),
  });
}

function closeFrame(frame: StackFrame, state: ParserState): void {
  if (frame.tag === 'testcase') {
    finalizeCase(frame as CaseFrame, state);
    return;
  }
  if (frame.tag === 'testsuite') {
    const suite = frame as SuiteFrame;
    verifySuiteCounts(suite, false);
    const parent = state.stack[state.stack.length - 1] as SuiteFrame | undefined;
    if (parent && (parent.tag === 'testsuite' || parent.tag === 'testsuites')) {
      parent.actualTests += suite.actualTests;
      parent.actualFailures += suite.actualFailures;
      parent.actualErrors += suite.actualErrors;
      parent.actualSkipped += suite.actualSkipped;
    }
    return;
  }
  if (frame.tag === 'testsuites') {
    const root = frame as SuiteFrame;
    verifySuiteCounts(root, true);
    state.rootTotals = root;
    state.closedRoot = true;
  }
}

function openElement(tag: string, attrs: Record<string, string>, selfClosing: boolean, state: ParserState): void {
  if (state.stack.length === 0) {
    if (tag !== 'testsuites') {
      throw new EpisodeReportError('invalid_junit', 'JUnit root element must be <testsuites>');
    }
    state.seenRoot = true;
    state.rootDurationMs = parseDurationMs(attrs.time);
    const frame: SuiteFrame = {
      tag: 'testsuites',
      name: attrs.name ?? '',
      declaredTests: parseNonNegInt(attrs.tests, 'tests'),
      declaredFailures: parseNonNegInt(attrs.failures, 'failures'),
      declaredErrors: parseNonNegInt(attrs.errors, 'errors'),
      declaredSkipped: parseNonNegInt(attrs.skipped, 'skipped'),
      actualTests: 0,
      actualFailures: 0,
      actualErrors: 0,
      actualSkipped: 0,
    };
    if (selfClosing) closeFrame(frame, state);
    else state.stack.push(frame);
    return;
  }

  const parent = state.stack[state.stack.length - 1]!;
  if (LEAF_ELEMENTS.has(parent.tag)) {
    throw new EpisodeReportError('malformed_junit', `unexpected child element inside <${parent.tag}>`);
  }
  const allowed = ALLOWED_CHILDREN[parent.tag];
  if (!allowed || !allowed.has(tag)) {
    throw new EpisodeReportError('unsupported_marker', `unsupported JUnit structural element inside <${parent.tag}>`);
  }

  let frame: StackFrame;
  if (tag === 'testsuite') {
    frame = {
      tag: 'testsuite',
      name: attrs.name ?? '',
      ...(attrs.file !== undefined ? { file: attrs.file } : {}),
      declaredTests: parseNonNegInt(attrs.tests, 'tests'),
      declaredFailures: parseNonNegInt(attrs.failures, 'failures'),
      declaredErrors: parseNonNegInt(attrs.errors, 'errors'),
      declaredSkipped: parseNonNegInt(attrs.skipped, 'skipped'),
      actualTests: 0,
      actualFailures: 0,
      actualErrors: 0,
      actualSkipped: 0,
    };
  } else if (tag === 'testcase') {
    if (!attrs.name || attrs.name.trim().length === 0) {
      throw new EpisodeReportError('incomplete_junit', 'JUnit <testcase> is missing required name attribute');
    }
    const suites = state.stack.filter((s): s is SuiteFrame => s.tag === 'testsuite');
    const fileSuite = suites[0];
    const fileSuiteIsPath =
      fileSuite !== undefined &&
      ((fileSuite.file !== undefined && fileSuite.file === fileSuite.name) ||
        fileSuite.name.includes('/') ||
        fileSuite.name.includes('\\'));
    const describeNames = suites
      .slice(1)
      .map((s) => s.name)
      .filter((n) => n.length > 0);
    frame = {
      tag: 'testcase',
      index: state.cases.length,
      describeNames,
      fileSuiteName: fileSuite && !fileSuiteIsPath && fileSuite.name.length > 0 ? fileSuite.name : null,
      classname: attrs.classname ?? '',
      name: attrs.name,
      durationMs: parseDurationMs(attrs.time),
      assertions: parseNonNegInt(attrs.assertions, 'assertions'),
      hasFailure: false,
      hasError: false,
      hasSkipped: false,
      todo: false,
    };
  } else {
    if (parent.tag === 'testcase') {
      const tc = parent as CaseFrame;
      if (tag === 'failure') tc.hasFailure = true;
      else if (tag === 'error') tc.hasError = true;
      else if (tag === 'skipped') {
        tc.hasSkipped = true;
        if (attrs.message === 'TODO') tc.todo = true;
      }
    }
    frame = { tag };
  }

  if (selfClosing) closeFrame(frame, state);
  else state.stack.push(frame);
}

export function parseBunJUnitXml(xml: string): ParsedJUnitReport {
  if (typeof xml !== 'string') {
    throw new EpisodeReportError('invalid_junit', 'JUnit XML input must be a string');
  }
  if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES) {
    throw new EpisodeReportError('oversized_junit', 'JUnit XML exceeds maximum allowed byte size');
  }

  const input = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const trimmedStart = input.trimStart();
  if (trimmedStart.length === 0) {
    throw new EpisodeReportError('invalid_junit', 'JUnit XML input is empty');
  }
  if (looksLikeTap(trimmedStart)) {
    throw new EpisodeReportError('unsupported_format', 'TAP input is unsupported; provide completed Bun JUnit XML');
  }
  if (!trimmedStart.startsWith('<')) {
    throw new EpisodeReportError('invalid_junit', 'input is not valid JUnit XML');
  }

  const len = input.length;
  let pos = 0;
  let seenXmlDecl = false;
  const state: ParserState = { stack: [], cases: [], seenRoot: false, closedRoot: false };

  while (pos < len) {
    if (input[pos] !== '<') {
      const nextLt = input.indexOf('<', pos);
      const end = nextLt === -1 ? len : nextLt;
      const chunk = input.slice(pos, end);
      if (state.stack.length === 0) {
        if (chunk.trim().length > 0) {
          throw new EpisodeReportError('malformed_junit', `unexpected text outside root element near offset ${pos}`);
        }
      } else if (chunk.includes(']]>')) {
        throw new EpisodeReportError('malformed_junit', `unexpected CDATA terminator in text near offset ${pos}`);
      }
      pos = end;
      continue;
    }

    if (input.startsWith('<!--', pos)) {
      const end = input.indexOf('-->', pos + 4);
      if (end === -1) throw new EpisodeReportError('truncated_junit', 'unclosed XML comment');
      if (input.slice(pos + 4, end).includes('--')) {
        throw new EpisodeReportError('malformed_junit', 'XML comment must not contain "--"');
      }
      pos = end + 3;
      continue;
    }

    if (input.startsWith('<![CDATA[', pos)) {
      if (state.stack.length === 0) {
        throw new EpisodeReportError('malformed_junit', 'CDATA section outside root element');
      }
      const end = input.indexOf(']]>', pos + 9);
      if (end === -1) throw new EpisodeReportError('truncated_junit', 'unclosed CDATA section');
      pos = end + 3;
      continue;
    }

    if (input.startsWith('<!', pos)) {
      throw new EpisodeReportError('unsupported_xml_dtd', 'XML DTD and entity declarations are not permitted');
    }

    if (input.startsWith('<?', pos)) {
      if (state.seenRoot || seenXmlDecl) {
        throw new EpisodeReportError('malformed_junit', 'unexpected XML processing instruction');
      }
      const end = input.indexOf('?>', pos + 2);
      if (end === -1) throw new EpisodeReportError('truncated_junit', 'unclosed XML declaration');
      if (!/^xml(?:[ \t\r\n]|$)/.test(input.slice(pos + 2, end))) {
        throw new EpisodeReportError('malformed_junit', 'unsupported XML processing instruction');
      }
      seenXmlDecl = true;
      pos = end + 2;
      continue;
    }

    if (input.startsWith('</', pos)) {
      pos += 2;
      const nameStart = pos;
      if (pos >= len || !isNameStart(input.charCodeAt(pos))) {
        throw new EpisodeReportError('malformed_junit', `invalid closing tag name near offset ${pos}`);
      }
      pos++;
      while (pos < len && isNameChar(input.charCodeAt(pos))) pos++;
      const tag = input.slice(nameStart, pos);
      while (pos < len && isSpace(input.charCodeAt(pos))) pos++;
      if (pos >= len) throw new EpisodeReportError('truncated_junit', 'JUnit XML truncated inside closing tag');
      if (input[pos] !== '>') {
        throw new EpisodeReportError('malformed_junit', `malformed closing tag near offset ${pos}`);
      }
      pos++;
      const popped = state.stack.pop();
      if (!popped || popped.tag !== tag) {
        throw new EpisodeReportError('malformed_junit', `unbalanced closing tag near offset ${nameStart}`);
      }
      closeFrame(popped, state);
      continue;
    }

    if (state.closedRoot) {
      throw new EpisodeReportError('malformed_junit', 'unexpected XML element after closing </testsuites>');
    }
    if (state.stack.length >= MAX_XML_DEPTH) {
      throw new EpisodeReportError('malformed_junit', 'JUnit XML nesting exceeds maximum allowed depth');
    }

    pos += 1;
    const tagStart = pos;
    if (pos >= len || !isNameStart(input.charCodeAt(pos))) {
      throw new EpisodeReportError('malformed_junit', `invalid opening tag name near offset ${pos}`);
    }
    pos++;
    while (pos < len && isNameChar(input.charCodeAt(pos))) pos++;
    const tag = input.slice(tagStart, pos);
    const { attrs, nextPos, selfClosing } = parseAttributes(input, pos);
    pos = nextPos;
    openElement(tag, attrs, selfClosing, state);
  }

  if (!state.closedRoot || state.stack.length > 0 || !state.rootTotals) {
    throw new EpisodeReportError('truncated_junit', 'JUnit XML ended before closing </testsuites>');
  }
  if (state.cases.length === 0 || state.rootTotals.actualTests === 0) {
    throw new EpisodeReportError('incomplete_junit', 'JUnit report contains zero executed testcases');
  }

  return {
    totalTests: state.rootTotals.actualTests,
    totalFailures: state.rootTotals.actualFailures,
    totalErrors: state.rootTotals.actualErrors,
    totalSkipped: state.rootTotals.actualSkipped,
    ...(state.rootDurationMs !== undefined ? { durationMs: state.rootDurationMs } : {}),
    cases: state.cases,
  };
}
