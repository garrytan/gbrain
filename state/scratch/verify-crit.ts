import { citationLineSource, CITATION_LINE_HEAD_CHARS as N } from '/code/garrytan/gbrain/src/core/persistence/segmented-citation-lines.ts';
for (const pre of ['- **2026-01-01** ', '- 2026年1月1日 ']) {
  const head = pre + '-'.repeat(N - pre.length);
  const whole = head + '-| notes/secret — summary';
  console.log(JSON.stringify({ pre, head: citationLineSource(head), whole: citationLineSource(whole) }));
}
