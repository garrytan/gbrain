import { describe, test, expect } from 'bun:test';
import {
  hasCJK,
  countCJKAwareWords,
  CJK_DENSITY_THRESHOLD,
  CJK_RANGES_REGEX,
  CJK_SLUG_CHARS,
  CJK_SENTENCE_DELIMITERS,
  CJK_CLAUSE_DELIMITERS,
  escapeLikePattern,
  splitCJKQueryTerms,
  stripKoreanParticle,
  cjkMatchTerms,
  chineseQuestionWords,
} from '../src/core/cjk.ts';

describe('hasCJK', () => {
  test('true on Han', () => {
    expect(hasCJK('品牌圣经')).toBe(true);
  });
  test('true on Hiragana', () => {
    expect(hasCJK('ひらがな')).toBe(true);
  });
  test('true on Katakana', () => {
    expect(hasCJK('カタカナ')).toBe(true);
  });
  test('true on Hangul Syllables', () => {
    expect(hasCJK('한글')).toBe(true);
  });
  test('false on ASCII', () => {
    expect(hasCJK('hello world')).toBe(false);
  });
  test('false on Latin-with-accents', () => {
    expect(hasCJK('café résumé')).toBe(false);
  });
  test('true on mixed CJK + ASCII', () => {
    expect(hasCJK('hello 世界')).toBe(true);
  });
  test('false on empty string', () => {
    expect(hasCJK('')).toBe(false);
  });
});

describe('countCJKAwareWords (30% density threshold)', () => {
  test('pure Chinese paragraph counts chars', () => {
    // 6 Han characters, all CJK → char count
    expect(countCJKAwareWords('品牌圣经测试用例')).toBe(8);
  });

  test('pure ASCII paragraph counts whitespace tokens', () => {
    expect(countCJKAwareWords('this is a normal english sentence')).toBe(6);
  });

  test('CJK-dominant mixed switches to char count', () => {
    // ~80% CJK by char count → char-count branch
    const s = '品牌圣经品牌圣经 is the brand';
    expect(countCJKAwareWords(s)).toBe(s.replace(/\s/g, '').length);
  });

  test('English doc with one Japanese term stays whitespace-tokenized', () => {
    // 1 CJK / ~50 non-whitespace chars = ~2%, well below 30%
    const s = 'the user wrote a long english blog post about マンガ and other interests';
    // Should NOT char-count (would be ~60). Should whitespace-tokenize.
    expect(countCJKAwareWords(s)).toBe((s.match(/\S+/g) || []).length);
  });

  test('exactly at 30% threshold uses CJK branch', () => {
    // 3 CJK chars + 7 ASCII non-ws chars = 10 total; 3/10 = 0.30 → CJK
    const s = '世界世 abcdefg';
    expect(countCJKAwareWords(s)).toBe(10);
  });

  test('just below threshold uses whitespace branch', () => {
    // 2 CJK + 8 ASCII = 10 total; 2/10 = 0.20 < 0.30 → whitespace
    const s = '世界 abcdefgh';
    expect(countCJKAwareWords(s)).toBe(2); // two whitespace-delimited tokens
  });

  test('empty string returns 0', () => {
    expect(countCJKAwareWords('')).toBe(0);
  });

  test('whitespace-only returns 0', () => {
    expect(countCJKAwareWords('   \n\t  ')).toBe(0);
  });
});

describe('constants', () => {
  test('CJK_DENSITY_THRESHOLD is 0.30', () => {
    expect(CJK_DENSITY_THRESHOLD).toBe(0.30);
  });

  test('CJK_RANGES_REGEX matches all four scripts', () => {
    expect(CJK_RANGES_REGEX.test('一')).toBe(true);
    expect(CJK_RANGES_REGEX.test('あ')).toBe(true);
    expect(CJK_RANGES_REGEX.test('カ')).toBe(true);
    expect(CJK_RANGES_REGEX.test('한')).toBe(true);
    expect(CJK_RANGES_REGEX.test('a')).toBe(false);
  });

  test('CJK_SLUG_CHARS can be embedded into a character class', () => {
    const re = new RegExp(`^[a-z0-9${CJK_SLUG_CHARS}]+$`);
    expect(re.test('品牌圣经')).toBe(true);
    expect(re.test('hello')).toBe(true);
    expect(re.test('hello-world')).toBe(false); // no hyphen in this test class
  });

  test('CJK_SENTENCE_DELIMITERS covers 。！？', () => {
    expect(CJK_SENTENCE_DELIMITERS).toEqual(['。', '！', '？']);
  });

  test('CJK_CLAUSE_DELIMITERS covers ；：，、', () => {
    expect(CJK_CLAUSE_DELIMITERS).toEqual(['；', '：', '，', '、']);
  });
});

describe('escapeLikePattern', () => {
  test('escapes % and _', () => {
    expect(escapeLikePattern('100% off_today')).toBe('100\\% off\\_today');
  });
  test('escapes backslash first', () => {
    // 'a\b' → 'a\\b' (backslash doubled)
    expect(escapeLikePattern('a\\b')).toBe('a\\\\b');
  });
  test('escapes all three meta-chars together', () => {
    expect(escapeLikePattern('a\\%b_c')).toBe('a\\\\\\%b\\_c');
  });
  test('no-op on plain text', () => {
    expect(escapeLikePattern('hello world')).toBe('hello world');
  });
  test('no-op on CJK', () => {
    expect(escapeLikePattern('测试')).toBe('测试');
  });
});

describe('splitCJKQueryTerms', () => {
  test('splits query by whitespace into terms', () => {
    expect(splitCJKQueryTerms('김대리 미팅')).toEqual(['김대리', '미팅']);
    expect(splitCJKQueryTerms('미팅 김대리')).toEqual(['미팅', '김대리']);
  });

  test('deduplicates terms while preserving original order', () => {
    expect(splitCJKQueryTerms('김대리 미팅 김대리')).toEqual(['김대리', '미팅']);
    expect(splitCJKQueryTerms('미팅 김대리 미팅')).toEqual(['미팅', '김대리']);
    expect(splitCJKQueryTerms('a b a c b')).toEqual(['a', 'b', 'c']);
  });

  test('handles consecutive whitespace, tabs, and newlines', () => {
    expect(splitCJKQueryTerms('김대리   미팅 \t\n 2026')).toEqual(['김대리', '미팅', '2026']);
    expect(splitCJKQueryTerms('  \t  주간   보고서  \n ')).toEqual(['주간', '보고서']);
  });

  test('returns single term for single-word queries', () => {
    expect(splitCJKQueryTerms('김대리')).toEqual(['김대리']);
    expect(splitCJKQueryTerms(' 한글 ')).toEqual(['한글']);
  });

  test('returns empty array on empty or whitespace-only input', () => {
    expect(splitCJKQueryTerms('')).toEqual([]);
    expect(splitCJKQueryTerms('   ')).toEqual([]);
    expect(splitCJKQueryTerms('\t\n\r ')).toEqual([]);
  });

  test('handles mixed CJK and alphanumeric queries', () => {
    expect(splitCJKQueryTerms('한국어 日本語 中文 English 123')).toEqual([
      '한국어',
      '日本語',
      '中文',
      'English',
      '123',
    ]);
  });
});


describe('stripKoreanParticle (#6666)', () => {
  test('strips the longest trailing particle', () => {
    expect(stripKoreanParticle('혈당에서')).toBe('혈당');
    expect(stripKoreanParticle('검진을')).toBe('검진');
    expect(stripKoreanParticle('병원으로')).toBe('병원');
    expect(stripKoreanParticle('진료실에서')).toBe('진료실');
    expect(stripKoreanParticle('결과에서는')).toBe('결과');
  });

  test('keeps a word that only ends in a particle syllable', () => {
    expect(stripKoreanParticle('회의')).toBe('회의');
    expect(stripKoreanParticle('결과')).toBe('결과');
    expect(stripKoreanParticle('도로')).toBe('도로');
    expect(stripKoreanParticle('에서')).toBe('에서');
    expect(stripKoreanParticle('는')).toBe('는');
  });

  test('leaves Chinese, Japanese and ASCII terms alone', () => {
    expect(stripKoreanParticle('席位')).toBe('席位');
    expect(stripKoreanParticle('東京で')).toBe('東京で');
    expect(stripKoreanParticle('LDL')).toBe('LDL');
    expect(stripKoreanParticle('LDL수치가')).toBe('LDL수치');
  });
});

describe('cjkMatchTerms (#6666)', () => {
  test('stems each term and drops duplicates in order', () => {
    expect(cjkMatchTerms('혈당에서 검진을')).toEqual(['혈당', '검진']);
    expect(cjkMatchTerms('혈당 혈당에서 수치')).toEqual(['혈당', '수치']);
    expect(cjkMatchTerms('席位 升级')).toEqual(['席位', '升级']);
  });
});

test('chineseQuestionWords returns at most six distinct literal words, never single characters (#13824)', () => {
  const q = '请问华为手机、外壳、屏幕、电池、保修、维修、门店和预约分别如何处理？';
  const words = chineseQuestionWords(q);
  expect(words).toContain('华为');
  expect(new Set(words).size).toBe(6);
  expect(words.every(w => w.length >= 2 && q.includes(w))).toBe(true);
  expect(chineseQuestionWords('王小明在哪里工作')).toEqual(['王小明', '工作']);
  expect(chineseQuestionWords('利率何时降至1.5％？')).toContain('1.5％');
  expect(chineseQuestionWords('预算'.repeat(130) + '？')).toEqual([]);
});

test('chineseQuestionWords leaves names, quotes, operators and other scripts alone', () => {
  for (const literal of ['王小明', '年度预算表', '答えは何ですか？', '회의時間？', '预算 OR 人事？', '“项目复盘？”', '＂项目复盘？＂', '什么？']) {
    expect(chineseQuestionWords(literal)).toEqual([]);
  }
});

test('chineseQuestionWords keeps connecting characters inside words and recognizes 多久', () => {
  const cases: Array<[string, string[]]> = [
    ['目的地是哪里？', ['目的地']],
    ['是否开放？', ['是否', '开放']],
    ['现在的汇率是多少', ['现在', '汇率']],
    ['北京到上海的高铁要多久', ['北京', '上海', '高铁']],
    ['快递需要多久', ['快递']],
    ['这次旅行的目的地是哪里？', ['目的地', '这次', '旅行']],
    ['目的地是否开放？', ['目的地', '开放']],
    ['现在的公园门票多少钱', ['公园', '门票']],
    ['是否可以退货', ['可以', '退货']],
    ['会议是用什么语言？', ['会议', '语言']],
    ['它的发现者是谁？', ['发现者']],
    ['有机农业是谁发起的？', ['有机', '农业', '发起']],
    ['是否有货？', ['是否', '有货']],
    ['現在有貨嗎？', ['現在', '有貨']],
    ['现在呢？', []],
    ['库存还有多少？', ['库存']],
    ['零件有着什么缺陷？', ['零件', '缺陷']],
    ['服务费是多少', ['服务费']],
    ['增长20%的原因是什么', ['20%', '增长', '原因']],
  ];
  for (const [query, expected] of cases) {
    expect([query, chineseQuestionWords(query)]).toEqual([query, expected]);
  }
});
