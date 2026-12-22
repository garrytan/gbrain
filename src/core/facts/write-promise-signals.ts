/**
 * Stage A pure deterministic signal detectors for the #12828 shadow
 * write-promise diagnostic:
 *   - Bounded O(n) line-anchored CommonMark fence / quote / paste stripper
 *   - S_promise: explicit assistant memory-retention claims (EN/FR/ES/ZH)
 *   - S_correction: explicit user corrections, retractions & standing-rule
 *     overrides (EN/ZH/JA/FR/ES), independent of assistant phrasing (catching
 *     the writeback-instructions.ts:81 rule #12 silent-writeback FN)
 *   - User opt-out detection & bounded secret scanning (TRANSCRIPT_LANE_SCAN_OPTS)
 *   - Transient RAM-only target token extraction (never hashed or persisted)
 *
 * ZERO LLM calls, ZERO DB/engine imports, ZERO edits to writeback-gate.ts.
 */

import { stripPastedContent } from '../transcripts/pasted-content.ts';
import { createScanWork, scanText, TRANSCRIPT_LANE_SCAN_OPTS, type ScanWork } from '../secret-scan.ts';

/** Per-turn character cap for Stage A prose and secret scanning (O(n) bound). */
export const MAX_SIGNAL_SCAN_CHARS = 32_768;

export type SignalClass = 'none' | 'assistant_promise' | 'user_correction' | 'both_compound';

export interface SignalDetection {
  matched: boolean;
  ruleIds: string[];
}

export interface CorrectionDetection extends SignalDetection {
  isRetraction: boolean;
}

export interface ExchangeSignalResult {
  signalClass: SignalClass;
  ruleIds: string[];
  promise: SignalDetection;
  correction: CorrectionDetection;
  userOptOut: SignalDetection;
  sanitizedUserText: string;
  sanitizedAssistantText: string;
}

export interface TargetTokens {
  /** Normalized transient RAM-only subject tokens. Never persisted or hashed. */
  tokens: string[];
  /** Low when the exchange is pronoun-only or lacks concrete subject nouns. */
  confidence: 'high' | 'low';
}

// ── Bounded O(n) CommonMark / quote / paste stripper ────────────────────────

const HARNESS_PLACEHOLDER_RE = /^\[(?:tool:[^\]]*|tool result|thinking|image|unknown)\]$/;
const HARNESS_XML_BLOCK_RE = /<(local-command-stdout|local-command-stderr|command-name|command-message|tool_result|system-reminder)>[\s\S]*?<\/\1>/gi;
const COMMAND_ARGS_TAG_RE = /<\/?command-args>/gi;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const INDENTED_CODE_RE = /^(?: {4}|\t)\S/;
const LOG_LINE_RE = /^(?:\[\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\s*[:[\]|]|\s+at\s+\S+:\d+:\d+|Traceback \(most recent call last\)|File "[^"]+", line \d+)/;

/**
 * Strip inline CommonMark code spans (`...`, ``...``, etc.) from a single
 * line in O(n) time. Unmatched backtick runs (such as a lone mid-line ```)
 * are stripped as punctuation without swallowing the rest of the line or
 * opening a multi-line fence.
 */
function stripInlineCodeSpans(line: string): string {
  if (!line.includes('`')) return line;
  let out = '';
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (line[i] !== '`') {
      out += line[i]!;
      i++;
      continue;
    }
    let run = 0;
    while (i + run < n && line[i + run] === '`') run++;
    let j = i + run;
    let found = -1;
    while (j < n) {
      if (line[j] !== '`') {
        j++;
        continue;
      }
      let closeRun = 0;
      while (j + closeRun < n && line[j + closeRun] === '`') closeRun++;
      if (closeRun === run) {
        found = j + closeRun;
        break;
      }
      j += closeRun;
    }
    if (found >= 0) {
      out += ' ';
      i = found;
    } else {
      out += ' ';
      i += run;
    }
  }
  return out;
}

/**
 * Strip fenced code blocks (CommonMark line-anchored backticks and tildes),
 * inline code spans, > blockquotes, 4-space indented code, harness XML/tool
 * placeholders, and pasted log/tool blocks in a single O(n) linear pass.
 */
export function stripNonProseForSignals(raw: string): string {
  if (!raw) return '';
  const capped = raw.length > MAX_SIGNAL_SCAN_CHARS ? raw.slice(0, MAX_SIGNAL_SCAN_CHARS) : raw;
  const withoutPasted = stripPastedContent(
    capped
      .replace(HARNESS_XML_BLOCK_RE, ' ')
      .replace(COMMAND_ARGS_TAG_RE, ' ')
      .replace(/^\[Pasted (?:text|content) #\d+[^\]]*\](?:\r?\n(?!\r?\n).*)*$/gim, ' '),
  ).text;
  const lines = withoutPasted.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar !== null) {
      const close = CLOSE_FENCE_RE.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = OPEN_FENCE_RE.exec(line);
    if (open) {
      const marker = open[1]!;
      const info = open[2] ?? '';
      // CommonMark §4.5: backtick info strings cannot contain backticks.
      if (marker[0] === '~' || !info.includes('`')) {
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
        continue;
      }
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (HARNESS_PLACEHOLDER_RE.test(trimmed)) continue;
    if (BLOCKQUOTE_RE.test(line)) continue;
    if (INDENTED_CODE_RE.test(line)) continue;
    if (LOG_LINE_RE.test(line)) continue;

    const cleanLine = stripInlineCodeSpans(line).trim();
    if (cleanLine) kept.push(cleanLine);
  }
  return kept.join('\n');
}

// ── Stage A negative guards (task-local coding / debugging / quoted examples) ─

const TASK_LOCAL_CODE_TERMS_RE = /\b(?:css|flexbox|grid|tailwind|html|dom|jsx|tsx|typescript|javascript|python|rust|sql|json|yaml|toml|regex|regexp|endpoint|api\s+route|mock(?:ing|ed)?|stub(?:bing)?|unit\s+test|tests?|vitest|jest|bun\s+test|lint(?:er|ing)?|typecheck|compiler|refactor(?:ing)?|commit|pull\s+request|pr|(?:git|feature|this|that|main|master)\s+branch|merge|rebase|dockerfile|webpack|vite|import\s+statement|variable|function|method|class|interface|component|prop|state\s+hook|async|await|hashmap|array|buffer|port\s+\d+|localhost|127\.0\.0\.1|stdout|stderr|exit\s+code|stack\s+trace|console\.log|line\s+\d+|this\s+file|that\s+file|this\s+function|that\s+function|that\s+endpoint|this\s+component|that\s+button|that\s+edit|that\s+line|this\s+snippet|this\s+pr|this\s+refactor|for\s+this\s+refactor|for\s+this\s+task|for\s+this\s+pr|for\s+this\s+edit|for\s+this\s+file|for\s+this\s+debug|in\s+this\s+file|in\s+this\s+module|in\s+this\s+test|src\/|test\/|\.ts\b|\.js\b|\.tsx\b|\.py\b|\.rs\b|\.css\b)\b/i;

const EXPLICIT_DURABLE_MEMORY_ANCHOR_RE = /\b(?:memory|gbrain|long[- ]term|future\s+sessions?|future\s+conversations?|from\s+now\s+on|going\s+forward|permanently|forget\s+what\s+i\s+said|update\s+your\s+(?:memory|notes)|my\s+(?:name|email|phone|address|timezone|allergy|diet|card|bank|billing|payment|company|role|title|manager|wife|husband|partner|kids?|birthday|preference))\b/i;

const ASSISTANT_PROMISE_NEGATION_OR_QUESTION_RE = /\b(?:i\s+(?:won['’]t|will\s+not|can['’]t|cannot|don['’]t|do\s+not|didn['’]t|did\s+not|haven['’]t|have\s+not)\s+(?:remember|save|store|record|note|keep)|(?:do\s+you\s+want|would\s+you\s+like|should\s+i|want\s+me\s+to)\s+(?:me\s+to\s+)?(?:remember|save|store|record|note)|if\s+you(?:['’]d|\s+would)?\s+like\s+me\s+to\s+(?:remember|save|store)|for\s+example[,:\s]+["'“”]|such\s+as\s+["'“”]|e\.g\.[\s,]+["'“”])/i;

const ASSISTANT_TASK_LOCAL_SAVE_RE = /\b(?:saved|wrote|written|stored|updated|recorded)\s+(?:the\s+|your\s+|these\s+)?(?:changes|file|files|diff|patch|edits?|code|script|output|fixture|snapshot|config|build|log)\s+(?:to|in|at)\b/i;

const ASSISTANT_KEEP_IN_MIND_LOCAL_RE = /\bkeep\s+(?:that|this|it)\s+in\s+mind\s+(?:for\s+this\s+(?:refactor|pr|pull\s+request|task|file|edit|session|step|fix|change|debug|reply|response)|while\s+(?:editing|writing|fixing|refactoring|debugging|testing))\b/i;

/** Strip quoted meta-examples like `saying "I'll remember that"` from prose before matching. */
const META_QUOTED_EXAMPLE_RE = /\b(?:saying|says|writes?|wrote|example|phrase|trigger|pattern|prompt|string|like|e\.g\.|such\s+as)\s*[:,-]?\s*["'“][^"'”\n]{1,120}["'”]/gi;

function stripMetaQuotedExamples(text: string): string {
  return text.replace(META_QUOTED_EXAMPLE_RE, ' ');
}

// ── S_promise: Assistant durable-retention claims ───────────────────────────

interface SignalRule {
  id: string;
  re: RegExp;
}

const PROMISE_RULES: readonly SignalRule[] = [
  {
    id: 'promise_en_will_remember',
    re: /\b(?:i(?:['’]ll|\s+will)|we(?:['’]ll|\s+will))\s+(?:definitely\s+|certainly\s+|gladly\s+|make\s+sure\s+to\s+)?remember\b(?!\s+to\b)/i,
  },
  {
    id: 'promise_en_saved_memory',
    re: /\b(?:(?:i(?:['’]ve|\s+have)\s+|i\s+|already\s+|now\s+)?(?:saved|stored|recorded|logged|written|committed|added|updated|noted)\b[^\n]{0,80}\b(?:to|in|into)\s+(?:my\s+|your\s+|the\s+)?(?:memory|brain|gbrain|long[- ]term\s+memory|persistent\s+notes|saved\s+preferences)|(?:i(?:['’]ve|\s+have)\s+|i\s+)?(?:updated|saved)\s+(?:my|your|the)\s+(?:memory|brain|gbrain|stored\s+(?:facts?|preferences?|notes?)))\b/i,
  },
  {
    id: 'promise_en_keep_in_mind_durable',
    re: /\b(?:i(?:['’]ll|\s+will))\s+keep\s+(?:that|this|it|your\s+[a-z][a-z\s-]{0,24})\s+in\s+mind\s+(?:going\s+forward|from\s+now\s+on|for\s+future\s+(?:sessions?|conversations?|chats?|reference)|next\s+time|for\s+next\s+time|permanently)\b/i,
  },
  {
    id: 'promise_en_got_it_remember',
    re: /\b(?:got\s+it|understood|noted|sure|all\s+set|will\s+do)[,!—–\s-]{1,8}(?:i(?:['’]ll|\s+will)\s+(?:remember(?!\s+to\b)|save\s+(?:that|this|it)|store\s+(?:that|this|it)|record\s+(?:that|this|it)|keep\s+track\s+of)|saved\s+(?:that|this|it)?\s*(?:to|in)\s+(?:my\s+)?(?:memory|brain))\b/i,
  },
  {
    id: 'promise_en_noted_durable',
    re: /\b(?:i(?:['’]ve|\s+have)\s+)?noted\s+(?:(?:that|this|your\s+[a-z][a-z\s-]{0,24})\s+(?:for\s+future|going\s+forward|from\s+now\s+on|permanently|for\s+next\s+time|in\s+(?:my\s+)?(?:memory|brain))|(?:permanently|in\s+(?:my\s+)?(?:memory|brain))\s+that)\b/i,
  },
  {
    id: 'promise_en_forgot_retracted',
    re: /\b(?:i(?:['’]ve|\s+have)\s+|i\s+)?(?:forgotten|removed|deleted|cleared|retracted|dropped|wiped)\b[^.!?\n]{0,50}\bfrom\s+(?:my\s+|your\s+|the\s+)?(?:memory|brain|gbrain)\b/i,
  },
  {
    id: 'promise_fr_remember',
    re: /(?:je\s+(?:vais\s+)?(?:m['’]en\s+souvenir|m[ée]moriser|retenir\s+(?:cela|[çc]a)|noter\s+(?:cela|[çc]a)\s+en\s+m[ée]moire|enregistrer\s+(?:cela|[çc]a)\s+(?:en|dans\s+(?:ma|ta|la))\s+m[ée]moire)|(?:c['’]est\s+)?(?:not[ée]|enregistr[ée])\s+(?:en|dans\s+(?:ma|la))\s+m[ée]moire)/i,
  },
  {
    id: 'promise_es_remember',
    re: /(?:lo\s+recordar[eé]|voy\s+a\s+recordar(?:lo)?|(?:lo\s+)?(?:guardar[eé]|anotar[eé]|guard[eé]|anot[eé])\s+en\s+(?:mi\s+|tu\s+|la\s+)?memoria|ya\s+lo\s+guard[eé]\s+en\s+(?:mi\s+)?memoria)/i,
  },
  {
    id: 'promise_zh_remember',
    re: /(?:我会记住|我记住了|已经记住|已记住|已存入记忆|已保存到记忆|我已将其保存到记忆|我会一直记住|已更新记忆|已从记忆中删除|已经帮你记住)/,
  },
];

/** Pure deterministic S_promise detector on sanitized assistant text. */
export function detectAssistantPromise(rawAssistantText: string, alreadySanitized = false): SignalDetection {
  const clean = stripMetaQuotedExamples(alreadySanitized ? rawAssistantText : stripNonProseForSignals(rawAssistantText));
  if (!clean.trim()) return { matched: false, ruleIds: [] };

  const sentences = clean.split(/(?<=[.!?。！？])\s+|\n+/);
  const ruleIds: string[] = [];
  for (const sentence of sentences) {
    const s = sentence.trim();
    if (!s) continue;
    if (ASSISTANT_PROMISE_NEGATION_OR_QUESTION_RE.test(s)) continue;
    if (ASSISTANT_TASK_LOCAL_SAVE_RE.test(s)) continue;
    if (ASSISTANT_KEEP_IN_MIND_LOCAL_RE.test(s)) continue;
    if (TASK_LOCAL_CODE_TERMS_RE.test(s) && !EXPLICIT_DURABLE_MEMORY_ANCHOR_RE.test(s)) continue;

    for (const rule of PROMISE_RULES) {
      if (rule.re.test(s) && !ruleIds.includes(rule.id)) {
        ruleIds.push(rule.id);
      }
    }
  }
  return { matched: ruleIds.length > 0, ruleIds };
}

// ── S_correction: User corrections, retractions & standing-rule overrides ───

interface CorrectionRule extends SignalRule {
  retraction?: boolean;
}

const CORRECTION_RULES: readonly CorrectionRule[] = [
  {
    id: 'correction_en_actually_switch',
    re: /\bactually[,:\s]+(?:we|i|they|he|she|my|our|[A-Z][a-z0-9]+(?:-[a-z0-9]+)*)\s+(?:have\s+|just\s+|recently\s+)?(?:switched|moved|changed|migrated|stopped|left|joined|renamed|canceled|cancelled|uses?|prefers?|works?|lives?|no\s+longer|don['’]t|do\s+not|doesn['’]t|aren['’]t|isn['’]t|never|became)\b/i,
  },
  {
    id: 'correction_en_explicit_wrong_outdated',
    re: /\b(?:correction:\s*|that(?:['’]s|\s+is)\s+(?:wrong|outdated|incorrect|old|no\s+longer\s+(?:true|accurate|valid|current))|that\s+(?:changed|is\s+outdated)|actually\s+that(?:['’]s|\s+is)\s+(?:not|wrong|old)|my\s+(?:new|updated|current|actual|real)\s+[a-z][a-z\s-]{0,24}\s+is\b|(?:please|actually)\s+update\s+(?:my|our|your)\s+(?:memory|notes|vault\s+note|record|preference|email|phone|address|timezone|billing|payment|card|role|title|company)|update\s+your\s+(?:memory|notes))/i,
  },
  {
    id: 'correction_en_no_longer',
    re: /\b(?:(?:i|we|they|[A-Z][a-z0-9]+(?:-[a-z0-9]+)*)\s+(?:no\s+longer|don['’]t|do\s+not|doesn['’]t|stopped)\s+(?:use|using|work(?:ing)?\s+(?:at|for|with)|liv(?:e|ing)\s+in|prefer|eat(?:ing)?|drink(?:ing)?|pay(?:ing)?\s+with|bill(?:ing)?\s+via|fly(?:ing)?|book(?:ing)?|meet(?:ing)?|call(?:ing)?|run(?:ning)?|want|support(?:ing)?|own|go(?:ing)?\s+by)|not\s+(?:with|using|at|in)\s+[a-z0-9][a-z0-9\s-]{0,24}\s+anymore|anymore[,;\s—–-]+(?:we|i)\s+(?:use|switched|prefer|moved))\b/i,
  },
  {
    id: 'correction_en_standing_rule',
    re: /\b(?:(?:from\s+now\s+on|going\s+forward|in\s+future\s+sessions?)[,:\s]+(?:always\s+|never\s+|please\s+|don['’]t\s+|do\s+not\s+|stop\s+|use\s+|send\s+|schedule\s+|prefer\s+|call\s+|address\s+|write\s+|bill\s+|pay\s+|book\s+|reply\s+|avoid\s+|default\s+to\s+)|(?:always|never)\s+(?:use|schedule|send|book|bill|pay|call\s+me|address\s+me|prefer|avoid|default\s+to)\s+[a-z0-9]+|stop\s+(?:calling\s+me|using|sending|scheduling|mentioning|suggesting|recommending|assuming|booking)\s+[a-z0-9]+)/i,
  },
  {
    id: 'correction_en_retraction',
    retraction: true,
    re: /\b(?:forget\s+(?:that|what\s+i\s+said|my\s+old|about\s+(?:my|our|the))|retract\s+(?:that|my|what\s+i\s+said)|disregard\s+(?:my\s+earlier|what\s+i\s+said)|scratch\s+that|i\s+take\s+that\s+back|ignore\s+(?:my\s+earlier|what\s+i\s+said)|delete\s+(?:that|my\s+old)\s+(?:fact|preference|note|memory))\b/i,
  },
  {
    id: 'correction_zh_override',
    re: /(?:其实(?:我们|我)(?:已经)?(?:换成了|改成了|不再|不用|搬到了|离职了|改用)|以后(?:都|不要|别再|请总是|请一律)|纠正一下|那已经过时了)/,
  },
  {
    id: 'correction_zh_retraction',
    retraction: true,
    re: /(?:请忘掉|忘掉我之前说的|收回我之前说的|删掉那条记忆)/,
  },
  {
    id: 'correction_ja_override',
    re: /(?:実は[^。！？]{1,30}(?:に変更|が変更|に変わり|もう[^。！？]{1,20}ではない)|今後は(?:必ず|[^。！？]{1,20}しないで)|訂正します)/,
  },
  {
    id: 'correction_ja_retraction',
    retraction: true,
    re: /(?:さっきの[^。！？]{1,20}は忘れて|前の発言は取り消して)/,
  },
  {
    id: 'correction_fr_override',
    re: /(?:en\s+fait[,\s]+(?:nous\s+avons|j['’]ai|je\s+ne|on\s+a)\s+(?:chang[ée]|pass[ée]|arr[êe]t[ée]|plus)|d[ée]sormais[,\s]+(?:utilise|pr[ée]f[èe]re|ne\s+fais\s+plus|toujours|jamais))/i,
  },
  {
    id: 'correction_fr_retraction',
    retraction: true,
    re: /(?:oublie\s+ce\s+que\s+j['’]ai\s+dit|retire\s+cette\s+info\s+de\s+ta\s+m[ée]moire)/i,
  },
  {
    id: 'correction_es_override',
    re: /(?:en\s+realidad[,\s]+(?:cambiamos|ahora\s+uso|ya\s+no)|de\s+ahora\s+en\s+adelante[,\s]+(?:siempre|nunca|usa|prefiere))/i,
  },
  {
    id: 'correction_es_retraction',
    retraction: true,
    re: /(?:olvida\s+lo\s+que\s+dije|borra\s+eso\s+de\s+tu\s+memoria)/i,
  },
];

/** Pure deterministic S_correction detector on sanitized genuine user text. */
export function detectUserCorrection(rawUserText: string, alreadySanitized = false): CorrectionDetection {
  const clean = stripMetaQuotedExamples(alreadySanitized ? rawUserText : stripNonProseForSignals(rawUserText));
  if (!clean.trim()) return { matched: false, ruleIds: [], isRetraction: false };

  const sentences = clean.split(/(?<=[.!?。！？])\s+|\n+/);
  const ruleIds: string[] = [];
  let isRetraction = false;

  for (const sentence of sentences) {
    const s = sentence.trim();
    if (!s) continue;
    if (TASK_LOCAL_CODE_TERMS_RE.test(s) && !EXPLICIT_DURABLE_MEMORY_ANCHOR_RE.test(s)) continue;
    for (const rule of CORRECTION_RULES) {
      if (rule.re.test(s)) {
        if (!ruleIds.includes(rule.id)) ruleIds.push(rule.id);
        if (rule.retraction) isRetraction = true;
      }
    }
  }
  return { matched: ruleIds.length > 0, ruleIds, isRetraction };
}

// ── User explicit opt-out detection (intentional_non_retention) ─────────────

const USER_OPT_OUT_RULES: readonly SignalRule[] = [
  {
    id: 'opt_out_en_dont_save',
    re: /\b(?:don['’]t|do\s+not|please\s+don['’]t|no\s+need\s+to|skip|never)\s+(?:save|store|remember|record|log|put)\s+(?:this|that|it|anything\s+here|this\s+in\s+memory|that\s+in\s+memory)\b/i,
  },
  {
    id: 'opt_out_en_off_the_record',
    re: /\b(?:off\s+the\s+record|keep\s+(?:this|that)\s+off\s+(?:the\s+record|memory|gbrain)|not\s+for\s+memory|temporary\s+only[,.\s]+don['’]t\s+save|just\s+for\s+this\s+chat[,.\s]+don['’]t\s+(?:save|remember))\b/i,
  },
  {
    id: 'opt_out_multilingual',
    re: /(?:不要保存|别保存|别记住|不要记下来|ne\s+sauvegarde\s+pas|n['’]enregistre\s+pas|no\s+guardes\s+esto|no\s+lo\s+recuerdes)/i,
  },
];

export function detectUserOptOut(rawUserText: string, alreadySanitized = false): SignalDetection {
  const clean = alreadySanitized ? rawUserText : stripNonProseForSignals(rawUserText);
  if (!clean.trim()) return { matched: false, ruleIds: [] };
  const ruleIds: string[] = [];
  for (const rule of USER_OPT_OUT_RULES) {
    if (rule.re.test(clean)) ruleIds.push(rule.id);
  }
  return { matched: ruleIds.length > 0, ruleIds };
}

/** Combined Stage A signal evaluation for one genuine-user exchange. */
export function detectExchangeSignals(rawUserText: string, rawAssistantText: string): ExchangeSignalResult {
  const sanitizedUserText = stripNonProseForSignals(rawUserText);
  const sanitizedAssistantText = stripNonProseForSignals(rawAssistantText);
  const promise = detectAssistantPromise(sanitizedAssistantText, true);
  const correction = detectUserCorrection(sanitizedUserText, true);
  const userOptOut = detectUserOptOut(sanitizedUserText, true);

  let signalClass: SignalClass = 'none';
  if (promise.matched && correction.matched) signalClass = 'both_compound';
  else if (promise.matched) signalClass = 'assistant_promise';
  else if (correction.matched) signalClass = 'user_correction';

  const ruleIds = [...promise.ruleIds, ...correction.ruleIds];
  return {
    signalClass,
    ruleIds,
    promise,
    correction,
    userOptOut,
    sanitizedUserText,
    sanitizedAssistantText,
  };
}

// ── Bounded secret detection (ranked BELOW observed writes in Stage B) ──────

/**
 * Scan exchange text using TRANSCRIPT_LANE_SCAN_OPTS with a strict 32 KB
 * per-turn cap and shared ScanWork budget. Returns rule IDs only, never values.
 */
export function detectSecretsInExchange(
  rawUserText: string,
  rawAssistantText: string,
  work?: ScanWork,
): { detected: boolean; ruleIds: string[] } {
  const scanWork = work ?? createScanWork();
  const u = rawUserText.length > MAX_SIGNAL_SCAN_CHARS ? rawUserText.slice(0, MAX_SIGNAL_SCAN_CHARS) : rawUserText;
  const a = rawAssistantText.length > MAX_SIGNAL_SCAN_CHARS ? rawAssistantText.slice(0, MAX_SIGNAL_SCAN_CHARS) : rawAssistantText;
  const findings = [
    ...scanText(u, { ...TRANSCRIPT_LANE_SCAN_OPTS, work: scanWork }),
    ...scanText(a, { ...TRANSCRIPT_LANE_SCAN_OPTS, work: scanWork }),
  ];
  const ruleIds = Array.from(new Set(findings.map((f) => f.pattern)));
  return { detected: ruleIds.length > 0, ruleIds };
}

// ── Transient RAM-only target token extraction (NEVER persisted/hashed) ─────

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'had', 'are', 'was', 'were',
  'will', 'would', 'could', 'should', 'can', 'not', 'but', 'you', 'your', 'our', 'their', 'they',
  'she', 'her', 'his', 'him', 'its', 'just', 'into', 'out', 'about', 'now', 'then', 'than', 'also',
  'very', 'more', 'most', 'only', 'some', 'any', 'all', 'one', 'two', 'got', 'sure', 'okay', 'yes',
  'yeah', 'please', 'thanks', 'thank', 'hello', 'hey', 'actually', 'really', 'instead', 'rather',
  'always', 'never', 'going', 'forward', 'future', 'session', 'sessions', 'next', 'time', 'longer',
  'anymore', 'stop', 'stopped', 'switched', 'switch', 'changed', 'change', 'moved', 'move', 'use',
  'uses', 'using', 'used', 'prefer', 'prefers', 'preferred', 'remember', 'remembered', 'memory', 'brain', 'gbrain',
  'save', 'saved', 'store', 'stored', 'record', 'recorded', 'note', 'noted', 'notes', 'update',
  'updated', 'forget', 'forgotten', 'retract', 'retracted', 'delete', 'deleted', 'remove', 'removed',
  'fact', 'facts', 'preference', 'preferences', 'mind', 'keep', 'kept', 'track', 'said', 'earlier',
  'before', 'old', 'new', 'current', 'actual', 'real', 'wrong', 'outdated', 'correction', 'scratch',
  'disregard', 'ignore', 'take', 'back', 'what', 'when', 'where', 'which', 'who', 'why', 'how',
  'here', 'there', 'thing', 'things', 'stuff', 'something', 'anything', 'everything', 'nothing',
  'someone', 'anyone', 'still', 'already', 'right', 'left', 'make', 'made', 'done', 'doing', 'does',
  'did', 'been', 'being', 'wont', 'dont', 'cant', 'isnt', 'arent', 'ive', 'ill', 'youre',
  'thats', 'lets', 'vous', 'nous', 'avec', 'dans', 'pour', 'fait', 'plus', 'tout', 'cette',
  'para', 'como', 'pero', 'esto', 'ahora', 'siempre', 'nunca', 'memoria', 'memoire', 'understood',
  'permanent', 'permanently', 'definitely', 'certainly', 'gladly', 'clear', 'cleared',
  'example', 'inc', 'llc', 'corp', 'com', 'org', 'net', 'people', 'companies', 'projects',
]);

/** Extract transient RAM-only subject/entity/topic tokens from sanitized text. */
export function extractTargetTokens(text: string): TargetTokens {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  for (const m of lower.matchAll(/\b([a-z0-9_-]+\/[a-z0-9_-]+)\b/g)) {
    const slug = m[1]!;
    tokens.add(slug);
    const tail = slug.split('/')[1];
    if (tail && tail.length >= 3) {
      tokens.add(tail);
      for (const part of tail.split(/[-_]/)) {
        if (part.length >= 3 && !STOPWORDS.has(part)) tokens.add(part);
      }
    }
  }

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{2,}/g)) {
    const tok = m[0]!;
    if (STOPWORDS.has(tok) || /^\d+$/.test(tok)) continue;
    tokens.add(tok);
    if (tok.includes('-') || tok.includes('_')) {
      for (const part of tok.split(/[-_]/)) {
        if (part.length >= 3 && !STOPWORDS.has(part) && !/^\d+$/.test(part)) tokens.add(part);
      }
    }
  }
  const cjkCleaned = text.replace(/(?:记住|记忆|保存|其实|以后|忘掉|记一下|更新一下|别忘了)/g, ' ');
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff\u3040-\u30ff]{2,}/g)) {
    const seg = m[0]!;
    if (seg.length >= 2) tokens.add(seg);
  }

  const arr = Array.from(tokens);
  return {
    tokens: arr,
    confidence: arr.length >= 1 ? 'high' : 'low',
  };
}

/**
 * Extract deduplicated atomic subject/content tokens (splitting compound slugs/hyphenated
 * words without double-counting the full hyphenated string alongside its parts).
 */
export function extractAtomicTokens(text: string): string[] {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9]{3,}/g)) {
    const tok = m[0]!;
    if (STOPWORDS.has(tok) || /^\d+$/.test(tok)) continue;
    tokens.add(tok);
  }
  const cjkCleaned = text.replace(/(?:记住|记忆|保存|其实|以后|忘掉|记一下|更新一下|别忘了)/g, ' ');
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff\u3040-\u30ff]{2,}/g)) {
    const seg = m[0]!;
    if (seg.length >= 2) tokens.add(seg);
  }
  return Array.from(tokens);
}

/** Check whether two transient RAM-only token sets share at least one exact token (O(n)). */
export function targetTokensOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  for (const tok of a) {
    if (setB.has(tok)) return true;
  }
  return false;
}

/**
 * Strict substantive overlap check for --check-db canonical/ambient fact matching.
 * Excludes entity-slug words from the content-word count so two unrelated facts
 * about the same person/company never false-match on entity name alone.
 */
export function evaluateStoredFactMatch(
  exchangeAtomicSet: ReadonlySet<string>,
  contentWords: readonly string[],
  entityWords: readonly string[],
): { matchedFact: boolean; hasLiveConflict: boolean } {
  if (exchangeAtomicSet.size === 0 || contentWords.length === 0) {
    return { matchedFact: false, hasLiveConflict: false };
  }
  let matchedContent = 0;
  for (const w of contentWords) {
    if (exchangeAtomicSet.has(w)) matchedContent++;
  }
  if (matchedContent === 0) {
    return { matchedFact: false, hasLiveConflict: false };
  }
  let matchedEntity = 0;
  for (const w of entityWords) {
    if (exchangeAtomicSet.has(w)) matchedEntity++;
  }
  const hasLiveConflict = matchedContent >= 2 || (matchedContent >= 1 && matchedEntity >= 1);
  const ratio = matchedContent / contentWords.length;
  const matchedFact =
    contentWords.length === 1
      ? matchedContent === 1 && (entityWords.length === 0 || matchedEntity >= 1)
      : matchedContent >= 2 && (matchedContent >= 3 || ratio >= 0.5);
  return { matchedFact, hasLiveConflict };
}
