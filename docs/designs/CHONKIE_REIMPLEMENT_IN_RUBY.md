# Chonkie Reimplementation in Ruby

Backup plan: reimplement Chonkie's chunking algorithms natively in Ruby/Rails. This document captures the complete algorithm specifications from the Chonkie Python source code so we can build equivalent functionality without the Python dependency.

**Status:** Reference document. Not currently planned for implementation (primary path is Python subprocess). Use this if the subprocess approach proves unreliable in production.

**Source:** All algorithms reverse-engineered from [Chonkie v1.x](https://github.com/chonkie-ai/chonkie) Python source.

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Data Model](#data-model)
3. [RecursiveChunker](#recursivechunker)
4. [SemanticChunker](#semanticchunker)
5. [SlumberChunker (LLM-Powered)](#slumberchunker-llm-powered)
6. [SentenceChunker](#sentencechunker)
7. [TokenChunker](#tokenchunker)
8. [OverlapRefinery](#overlaprefinery)
9. [Savitzky-Golay Filter](#savitzky-golay-filter)
10. [Mapping to Our Codebase](#mapping-to-our-codebase)
11. [Implementation Order](#implementation-order)
12. [Estimated LOC](#estimated-loc)

---

## Architecture Overview

Chonkie's architecture is a pipeline: **Chunker -> Refinery -> Output**.

```
Input Text
    │
    ▼
┌──────────────────────┐
│  Chunker (one of)    │
│  - RecursiveChunker  │  Split text into semantic units
│  - SemanticChunker   │
│  - SlumberChunker    │
│  - SentenceChunker   │
│  - TokenChunker      │
└──────────┬───────────┘
           │  Array[Chunk]
           ▼
┌──────────────────────┐
│  Refinery (optional) │
│  - OverlapRefinery   │  Add context from adjacent chunks
│  - EmbeddingsRefinery│  (we skip this — embeddings handled by EmbeddingService)
└──────────┬───────────┘
           │  Array[Chunk]
           ▼
       Output
```

Key design principles from Chonkie:
- **Chunkers are stateless** — no side effects, pure text-in/chunks-out
- **Token counting is centralized** — all chunkers use a shared tokenizer interface
- **Refineries are post-processors** — they take chunks and add context, never split further
- **Chunk boundaries preserve character offsets** — every chunk tracks start_index/end_index into the original text

### What We Skip

- **Tokenizer abstraction**: Chonkie supports tiktoken, HuggingFace tokenizers, etc. We use a simple `text.length / 4.0` estimate (matches OpenAI's rule of thumb) or `tiktoken_ruby` gem if precision matters.
- **EmbeddingsRefinery**: Chonkie can embed chunks and add embeddings to the Chunk object. We already do this in `EmbeddingService.embed_batch` after chunking.
- **pgvector integration**: Chonkie has built-in pgvector support. We handle DB writes through ActiveRecord + `neighbor` gem.
- **CodeChunker**: Tree-sitter based code splitting. Not relevant for our content (news articles, tweets, transcripts).
- **FastChunker**: Rust-accelerated version of RecursiveChunker. Performance optimization we don't need at our scale.
- **LateChunker**: Embed-then-split approach requiring access to model internals. Not compatible with OpenAI's API (we'd need to run our own embedding model).

---

## Data Model

### Chunk

```
Chunk
  text:        String    # The chunk content
  start_index: Integer   # Character offset in original text
  end_index:   Integer   # Character offset in original text (exclusive)
  token_count: Integer   # Estimated token count
  context:     String?   # Added by OverlapRefinery (prefix/suffix from neighbors)
```

In our codebase, this maps to `ContentChunk` attributes:
- `chunk_text` = `text`
- `chunk_position` = index in the array (0-based)
- `embedding` = computed separately by EmbeddingService
- `start_index` / `end_index` = new fields (add if needed for debugging, not strictly required)
- `context` = not stored; if using OverlapRefinery, prepend context to chunk_text before embedding

### Sentence (internal to SemanticChunker)

```
Sentence
  text:      String    # Sentence text
  index:     Integer   # Position in sentence array
  embedding: Vector    # Embedding vector (from EmbeddingService)
```

### RecursiveLevel (internal to RecursiveChunker)

```
RecursiveLevel
  delimiters:    Array[String]   # e.g., ["\n\n"], ["\n"], [". ", "! ", "? "]
  whitespace:    Boolean         # Whether to split on whitespace at this level
```

---

## RecursiveChunker

**Purpose:** Split text hierarchically using structural delimiters (paragraphs first, then sentences, then words). This preserves document structure better than naive word splitting.

**When to use:** Default chunker for all content. Replaces our current `ContentChunk.chunk_text`.

### Algorithm

```
RecursiveChunker(chunk_size=512, chunk_overlap=50, rules=DEFAULT_RULES)

DEFAULT_RULES = [
  Level 0: delimiters=["\n\n"]                    # Double newline (paragraphs)
  Level 1: delimiters=["\n"]                       # Single newline
  Level 2: delimiters=[". ", "! ", "? ", ".\n"]    # Sentence endings
  Level 3: delimiters=[" "]                        # Words (whitespace)
  Level 4: whitespace=true                         # Character-level (fallback)
]

def chunk(text) -> Array[Chunk]:
  return _recursive_chunk(text, level=0)

def _recursive_chunk(text, level) -> Array[Chunk]:
  if token_count(text) <= chunk_size:
    return [Chunk(text)]

  if level >= rules.length:
    # Hit bottom level — force-split by token count
    return _force_split(text, chunk_size)

  # Step 1: Split text at current level's delimiters
  pieces = _split_at_delimiters(text, rules[level].delimiters)

  # Step 2: Greedily merge adjacent pieces that fit within chunk_size
  merged = _greedy_merge(pieces, chunk_size)

  # Step 3: For any merged group still over chunk_size, recurse to next level
  result = []
  for group in merged:
    if token_count(group) <= chunk_size:
      result << Chunk(group)
    else:
      result += _recursive_chunk(group, level + 1)

  return result
```

### Split at Delimiters

```
def _split_at_delimiters(text, delimiters) -> Array[String]:
  # Split by first delimiter found, keeping the delimiter attached
  # to the preceding piece (so "Hello. World" -> ["Hello. ", "World"])
  pieces = [text]
  for delimiter in delimiters:
    new_pieces = []
    for piece in pieces:
      parts = piece.split(delimiter)
      parts.each_with_index do |part, i|
        # Re-attach delimiter to end of each part (except last)
        if i < parts.length - 1
          new_pieces << part + delimiter
        else
          new_pieces << part unless part.empty?
        end
      end
    pieces = new_pieces
  return pieces
```

### Greedy Merge

```
def _greedy_merge(pieces, chunk_size) -> Array[String]:
  groups = []
  current = ""
  for piece in pieces:
    candidate = current + piece
    if token_count(candidate) <= chunk_size:
      current = candidate
    else:
      groups << current unless current.empty?
      current = piece
  groups << current unless current.empty?
  return groups
```

### Force Split (bottom level)

```
def _force_split(text, chunk_size) -> Array[Chunk]:
  # When even character-level splitting can't find a boundary,
  # split by token count directly
  words = text.split(/\s+/)
  chunks = []
  current_words = []
  current_tokens = 0
  for word in words:
    word_tokens = token_count(word)
    if current_tokens + word_tokens > chunk_size && current_words.any?
      chunks << Chunk(current_words.join(" "))
      current_words = []
      current_tokens = 0
    current_words << word
    current_tokens += word_tokens
  chunks << Chunk(current_words.join(" ")) if current_words.any?
  return chunks
```

### Overlap

Chonkie's RecursiveChunker does NOT handle overlap internally. Overlap is added by the `OverlapRefinery` post-processor (see below). This is a clean separation of concerns.

### Ruby Implementation Notes

- **Token counting**: Use `(text.length / 4.0).ceil` as estimate (matches our existing `estimate_tokens`). For more precision, add `tiktoken_ruby` gem.
- **Delimiter rules**: The default 5-level hierarchy works well for English prose. Consider adding `"—"` (em dash) and `"; "` (semicolon) to Level 2 for news articles.
- **Performance**: Pure string operations, no external dependencies. Should be <1ms for typical articles (1000-5000 words).

---

## SemanticChunker

**Purpose:** Split text at natural topic boundaries by analyzing embedding similarity between sentences. Uses signal processing (Savitzky-Golay filter) to find smooth topic transitions rather than relying on arbitrary thresholds.

**When to use:** High-value content where chunk quality matters (feature articles, long-form analysis). More expensive than RecursiveChunker (~1 embedding API call per chunk boundary detection).

### Algorithm

```
SemanticChunker(
  chunk_size=512,
  similarity_threshold=nil,          # Auto-computed if nil
  similarity_percentile=nil,         # Auto-computed if nil
  initial_sentences=1,               # Sentences per initial group
  min_sentences=1,                   # Minimum sentences between splits
  savgol_window=5,                   # Savitzky-Golay window size
  savgol_polyorder=2                 # Savitzky-Golay polynomial order
)

def chunk(text) -> Array[Chunk]:
  # Step 1: Split into sentences
  sentences = _split_sentences(text)
  return [Chunk(text)] if sentences.length <= 1

  # Step 2: Embed each sentence
  embeddings = EmbeddingService.embed_batch(sentences.map(&:text))
  sentences.each_with_index { |s, i| s.embedding = embeddings[i] }

  # Step 3: Compute adjacent-pair cosine similarity
  similarities = []
  for i in 0...(sentences.length - 1):
    sim = cosine_similarity(sentences[i].embedding, sentences[i+1].embedding)
    similarities << sim

  # Step 4: Find topic boundaries using Savitzky-Golay
  boundaries = _find_boundaries_savgol(similarities)

  # Step 5: Split sentences at boundaries and merge into chunks
  return _split_at_boundaries(sentences, boundaries)
```

### Boundary Detection (Savitzky-Golay Method)

This is the sophisticated approach from Chonkie. Instead of just using a percentile threshold, it:
1. Smooths the similarity curve to remove noise
2. Finds the derivative (rate of change)
3. Identifies local minima (points where similarity stops decreasing and starts increasing = topic transitions)

```
def _find_boundaries_savgol(similarities) -> Array[Integer]:
  return [] if similarities.length < savgol_window

  # Step 1: Apply Savitzky-Golay filter to get smoothed 1st derivative
  first_derivative = savgol_filter(
    similarities,
    window_length: savgol_window,
    polyorder: savgol_polyorder,
    deriv: 1                          # 1st derivative
  )

  # Step 2: Apply again to get 2nd derivative
  second_derivative = savgol_filter(
    similarities,
    window_length: savgol_window,
    polyorder: savgol_polyorder,
    deriv: 2                          # 2nd derivative
  )

  # Step 3: Find local minima
  # A local minimum occurs where:
  #   - 1st derivative crosses zero (changes sign from negative to positive)
  #   - 2nd derivative is positive (confirms it's a minimum, not maximum)
  boundaries = []
  for i in 1...first_derivative.length:
    if first_derivative[i-1] < 0 && first_derivative[i] >= 0:
      if second_derivative[i] > 0:
        boundaries << i

  # Step 4: Filter by minimum distance between boundaries
  filtered = [boundaries.first]
  for b in boundaries[1..]:
    if b - filtered.last >= min_sentences:
      filtered << b

  return filtered
```

### Fallback: Percentile Threshold Method

Simpler alternative if Savitzky-Golay is too complex for initial implementation:

```
def _find_boundaries_percentile(similarities) -> Array[Integer]:
  threshold = if similarity_threshold
    similarity_threshold
  else
    # Use percentile of similarity distribution
    sorted = similarities.sort
    percentile_idx = (sorted.length * (similarity_percentile || 0.25)).floor
    sorted[percentile_idx]
  end

  boundaries = []
  for i in 0...similarities.length:
    if similarities[i] < threshold:
      # Low similarity = topic boundary
      if boundaries.empty? || (i - boundaries.last) >= min_sentences:
        boundaries << i + 1   # Split AFTER the low-similarity point

  return boundaries
```

### Sentence Splitting

```
def _split_sentences(text) -> Array[Sentence]:
  # Use regex for sentence boundary detection
  # Handles abbreviations, decimal numbers, URLs, etc.
  sentences = text.split(/(?<=[.!?])\s+(?=[A-Z])/)

  # Filter empty sentences
  sentences.reject!(&:blank?)

  # Track character offsets
  offset = 0
  sentences.map.with_index do |s, i|
    start = text.index(s, offset)
    offset = start + s.length
    Sentence(text: s, index: i, start_index: start, end_index: offset)
  end
end
```

### Ruby Implementation Notes

- **Cost**: Each call embeds all sentences in the text. For a 2000-word article (~100 sentences), that's one `embed_batch` call with 100 items. At $0.00013/1K tokens, ~$0.003 per article. Acceptable for high-value content.
- **Savitzky-Golay**: ~40 lines of Ruby (see dedicated section below). Pure math, no dependencies.
- **Sentence splitting**: Ruby's `split` with lookbehind/lookahead regex works for most English text. For production, consider the `pragmatic_segmenter` gem.
- **Cache embeddings**: If the same text is chunked multiple times (e.g., RECHUNK=1), cache sentence embeddings to avoid redundant API calls.

---

## SlumberChunker (LLM-Powered)

**Purpose:** Use an LLM to identify topic boundaries. Most accurate chunking but most expensive. Best for high-value content where chunk quality directly impacts output quality.

**When to use:** Post-generation pipeline only. Called on RAG-discovered sources in `materialize_rag_discoveries` to re-chunk content before it's used as context for writing.

### Algorithm

```
SlumberChunker(
  chunk_size=512,
  candidate_size=128,        # Token size of pre-split candidates
  llm_model="gpt-4o-mini"   # Fast, cheap model for boundary detection
)

def chunk(text) -> Array[Chunk]:
  # Step 1: Pre-split into small candidates (~128 tokens each)
  candidates = _pre_split(text, candidate_size)
  return candidates if candidates.length <= 1

  # Step 2: Slide a window through candidates, ask LLM where topics change
  split_points = []
  window_size = chunk_size / candidate_size   # e.g., 512/128 = 4 candidates per window

  i = 0
  while i < candidates.length - 1:
    window_end = [i + window_size, candidates.length].min
    window_candidates = candidates[i...window_end]

    # Step 3: Ask LLM to identify split points within this window
    new_splits = _ask_llm_for_splits(window_candidates, offset=i)
    split_points += new_splits

    # Advance window past the last split point (or by 1 if no splits found)
    if new_splits.any?
      i = new_splits.last + 1
    else
      i += 1

  # Step 4: Merge candidates between split points into final chunks
  return _merge_at_split_points(candidates, split_points)
```

### LLM Prompt

```
def _ask_llm_for_splits(candidates, offset) -> Array[Integer]:
  # Format candidates with index markers
  numbered_text = candidates.each_with_index.map do |c, i|
    "[#{offset + i}] #{c.text}"
  end.join("\n")

  prompt = <<~PROMPT
    Below is a passage split into numbered segments. Identify the segment
    numbers where a significant topic change occurs. A topic change means
    the text shifts to discussing a substantially different subject.

    Return ONLY a JSON array of segment numbers where splits should occur.
    If no clear topic changes exist, return an empty array [].

    Text:
    #{numbered_text}
  PROMPT

  response = LlmService.generate(prompt, model: "gpt-4o-mini", temperature: 0)
  JSON.parse(response).select { |n| n.is_a?(Integer) }
rescue JSON::ParserError
  []   # If LLM returns unparseable response, don't split
end
```

### Pre-Split

```
def _pre_split(text, candidate_size) -> Array[Chunk]:
  # Use RecursiveChunker with small chunk_size to create candidates
  # This ensures candidates break at natural boundaries (sentences, paragraphs)
  # rather than mid-word
  RecursiveChunker.new(chunk_size: candidate_size, chunk_overlap: 0).chunk(text)
end
```

### Merge at Split Points

```
def _merge_at_split_points(candidates, split_points) -> Array[Chunk]:
  return [Chunk(candidates.map(&:text).join(""))] if split_points.empty?

  chunks = []
  split_points = [0] + split_points + [candidates.length]
  split_points.uniq!.sort!

  split_points.each_cons(2) do |start_idx, end_idx|
    merged_text = candidates[start_idx...end_idx].map(&:text).join("")
    chunks << Chunk(merged_text) unless merged_text.blank?
  end

  chunks
end
```

### Ruby Implementation Notes

- **Cost**: ~$0.01 per article (4-5 LLM calls with gpt-4o-mini at $0.15/1M input tokens). Only used for post-generation pipeline.
- **Pre-split reuses RecursiveChunker**: SlumberChunker depends on RecursiveChunker for candidate generation. Implement RecursiveChunker first.
- **Error handling**: LLM responses may not be valid JSON. Always wrap in rescue, default to no splits (conservative — better to have one big chunk than garbage boundaries).
- **Model choice**: gpt-4o-mini is fast and cheap. Could also use claude-3-haiku. The prompt is simple enough that model quality doesn't matter much.

---

## SentenceChunker

**Purpose:** Simple sentence-based chunking. Groups consecutive sentences until reaching chunk_size. Less sophisticated than RecursiveChunker but faster and simpler.

**When to use:** Not recommended for our use case (RecursiveChunker is strictly better). Documented for completeness.

### Algorithm

```
SentenceChunker(chunk_size=512, chunk_overlap=0, min_sentences_per_chunk=1)

def chunk(text) -> Array[Chunk]:
  sentences = split_sentences(text)

  chunks = []
  current_sentences = []
  current_tokens = 0

  for sentence in sentences:
    sent_tokens = token_count(sentence.text)

    if current_tokens + sent_tokens > chunk_size && current_sentences.length >= min_sentences_per_chunk:
      chunks << Chunk(current_sentences.map(&:text).join(" "))
      current_sentences = []
      current_tokens = 0

    current_sentences << sentence
    current_tokens += sent_tokens

  chunks << Chunk(current_sentences.map(&:text).join(" ")) if current_sentences.any?
  return chunks
```

---

## TokenChunker

**Purpose:** Split text by token count with optional overlap. Simplest possible chunker.

**When to use:** Not recommended (this is essentially what we already have). Documented for completeness.

### Algorithm

```
TokenChunker(chunk_size=512, chunk_overlap=50)

def chunk(text) -> Array[Chunk]:
  tokens = tokenize(text)   # In Chonkie, uses actual tokenizer
  chunks = []
  start = 0
  while start < tokens.length:
    end_idx = [start + chunk_size, tokens.length].min
    chunk_tokens = tokens[start...end_idx]
    chunks << Chunk(detokenize(chunk_tokens))
    start += chunk_size - chunk_overlap
  return chunks
```

This is functionally identical to our current `ContentChunk.chunk_text` but operating on tokens instead of words.

---

## OverlapRefinery

**Purpose:** Post-processor that adds context from neighboring chunks. After chunking, each chunk gets a prefix (from the previous chunk) and/or suffix (from the next chunk) to provide continuity.

**When to use:** Applied after RecursiveChunker or SemanticChunker to add inter-chunk context. Improves retrieval quality by ensuring chunks aren't missing surrounding context.

### Algorithm

```
OverlapRefinery(
  overlap_size=50,         # Tokens of context to add
  mode=:suffix,            # :prefix, :suffix, or :both
  merge_context=true       # Whether to prepend/append context to chunk text
)

def refine(chunks) -> Array[Chunk]:
  return chunks if chunks.length <= 1

  refined = chunks.map(&:dup)

  chunks.each_with_index do |chunk, i|
    context_parts = []

    # Prefix: tail of previous chunk
    if [:prefix, :both].include?(mode) && i > 0:
      prev_text = chunks[i - 1].text
      prefix = _tail_tokens(prev_text, overlap_size)
      context_parts << "..." + prefix

    # Suffix: head of next chunk
    if [:suffix, :both].include?(mode) && i < chunks.length - 1:
      next_text = chunks[i + 1].text
      suffix = _head_tokens(next_text, overlap_size)
      context_parts << suffix + "..."

    if context_parts.any?:
      refined[i].context = context_parts.join(" ")
      if merge_context:
        refined[i].text = [refined[i].context, refined[i].text].compact.join(" ")

  return refined

def _tail_tokens(text, n) -> String:
  words = text.split
  words.last([n, words.length].min).join(" ")

def _head_tokens(text, n) -> String:
  words = text.split
  words.first([n, words.length].min).join(" ")
```

### Ruby Implementation Notes

- **Our current approach**: We already have word-level overlap in `ContentChunk.chunk_text` (50-word overlap baked into the sliding window). The OverlapRefinery is a cleaner separation — chunk without overlap first, then add context as a post-processing step.
- **Decision**: For the initial implementation, keep overlap in RecursiveChunker's greedy merge (simpler). Consider extracting to OverlapRefinery later if we need different overlap strategies for different content types.

---

## Savitzky-Golay Filter

The mathematical core of SemanticChunker's boundary detection. This is a standard signal processing algorithm — we're reimplementing it from first principles, not from Chonkie's code specifically.

### What It Does

Given a noisy signal (our similarity curve between adjacent sentences), the Savitzky-Golay filter:
1. Fits a polynomial to a sliding window of points
2. Uses the polynomial coefficients to compute smoothed values and derivatives
3. The 1st derivative tells us the rate of change (where similarity is increasing/decreasing)
4. Local minima of the original signal = zero-crossings of the 1st derivative where 2nd derivative is positive

### Algorithm

```
def savgol_filter(data, window_length:, polyorder:, deriv: 0) -> Array[Float]:
  # Validate inputs
  raise if window_length.even?          # Must be odd
  raise if window_length < polyorder + 1
  raise if data.length < window_length

  half_window = window_length / 2

  # Step 1: Build the Vandermonde-like matrix for the polynomial fit
  # Each row represents a point in the window [-half..+half]
  # Each column is a power of that point [x^0, x^1, ..., x^polyorder]
  j_matrix = Matrix.build(window_length, polyorder + 1) do |row, col|
    (row - half_window) ** col
  end

  # Step 2: Compute the pseudoinverse: (J^T * J)^-1 * J^T
  # The row corresponding to 'deriv' gives us the convolution coefficients
  jt = j_matrix.transpose
  coeffs = (jt * j_matrix).inverse * jt

  # The convolution kernel for the desired derivative
  # Scale by factorial(deriv) to get actual derivative values
  kernel = coeffs.row(deriv).to_a
  kernel = kernel.map { |c| c * factorial(deriv) }

  # Step 3: Convolve the kernel with the data
  # Pad edges by reflecting the signal
  padded = reflect_pad(data, half_window)

  result = []
  for i in 0...data.length:
    window = padded[i...(i + window_length)]
    value = kernel.zip(window).sum { |k, v| k * v }
    result << value

  return result

def reflect_pad(data, n) -> Array[Float]:
  # Reflect the edges to avoid boundary artifacts
  # [a, b, c, d, e] with n=2 -> [c, b, a, b, c, d, e, d, c]
  left_pad = data[1..n].reverse
  right_pad = data[-(n+1)..-2].reverse
  left_pad + data + right_pad

def factorial(n):
  (1..n).reduce(1, :*)
```

### Ruby Implementation Notes

- **Matrix operations**: Use Ruby's `matrix` stdlib (`require 'matrix'`). It supports `inverse`, `transpose`, and multiplication. Performance is fine for small matrices (polyorder is typically 2-3, so matrices are 5x3 or 7x4).
- **Window size**: Default `window_length=5, polyorder=2` means we're fitting a quadratic to 5 points. This is a 5x3 matrix — trivial computation.
- **Edge cases**: If the similarity array has fewer points than `window_length`, skip Savitzky-Golay and fall back to the percentile threshold method.
- **Total LOC**: ~40 lines for the complete Savitzky-Golay implementation including padding and factorial.
- **Verification**: Compare output against `scipy.signal.savgol_filter` on the same input data to validate correctness.

---

## Mapping to Our Codebase

### New Files

| File | Purpose | LOC Estimate |
|------|---------|-------------|
| `app/services/text_chunker.rb` | Main entry point. Dispatches to strategy. | ~30 |
| `app/services/text_chunker/recursive_chunker.rb` | RecursiveChunker implementation | ~80 |
| `app/services/text_chunker/semantic_chunker.rb` | SemanticChunker with Savitzky-Golay | ~100 |
| `app/services/text_chunker/slumber_chunker.rb` | LLM-powered topic detection | ~80 |
| `app/services/text_chunker/overlap_refinery.rb` | Post-processing overlap (if extracted) | ~30 |
| `app/services/text_chunker/savitzky_golay.rb` | Signal processing math | ~40 |

### Modified Files

| File | Change |
|------|--------|
| `app/models/content_chunk.rb` | `chunk_text` delegates to `TextChunker.chunk` |
| `app/services/content_ingestion_service.rb` | Dispatch: `TextChunker.chunk(text, strategy:)` based on source_type |
| `app/services/blog_post_rag_service.rb` | Delete duplicate `chunk_text`, call `TextChunker.chunk` |
| `app/services/content_summarizer.rb` | Replace `chunk_content` with `TextChunker.chunk(text, chunk_size: 6000, chunk_overlap: 0)` |
| `app/services/concerns/post_generation_core.rb` | Add `LlmTextChunker.rechunk!` in `materialize_rag_discoveries` |
| `config/constants.yml` | Add `strategy: recursive` to chunking config |

### Test Files

| File | Purpose |
|------|---------|
| `test/services/text_chunker_test.rb` | Unit tests for all strategies |
| `test/services/text_chunker/recursive_chunker_test.rb` | Edge cases for recursive splitting |
| `test/services/text_chunker/semantic_chunker_test.rb` | Boundary detection validation |
| `test/services/text_chunker/slumber_chunker_test.rb` | LLM prompt/parse testing |
| `test/services/text_chunker/savitzky_golay_test.rb` | Mathematical correctness |
| `test/evals/chunking_eval.rb` | LLM-judged chunk quality eval |

---

## Implementation Order

### Phase 1: RecursiveChunker (replaces naive chunking)

1. `TextChunker` service with `chunk(text, strategy:, chunk_size:, chunk_overlap:)` interface
2. `RecursiveChunker` with 5-level hierarchy
3. Update `ContentChunk.chunk_text` to delegate
4. Delete duplicate in `BlogPostRagService`
5. Update `ContentSummarizer` to use `TextChunker.chunk(text, chunk_size: 6000, chunk_overlap: 0)`
6. Tests for all edge cases
7. `RECHUNK=1` rake task for re-indexing

### Phase 2: SemanticChunker (high-value content)

1. `SavitzkyGolay` module (pure math)
2. `SemanticChunker` with adjacent-pair similarity + Savitzky-Golay boundary detection
3. Wire into `ContentIngestionService` for feature articles
4. Tests + eval suite

### Phase 3: SlumberChunker (post-generation pipeline)

1. `SlumberChunker` service (~80 lines)
2. `LlmTextChunker.rechunk!` method
3. Wire into `materialize_rag_discoveries`
4. Tests + eval comparison

---

## Estimated LOC

| Component | Lines |
|-----------|-------|
| TextChunker (dispatcher) | ~30 |
| RecursiveChunker | ~80 |
| SemanticChunker | ~100 |
| SlumberChunker | ~80 |
| SavitzkyGolay | ~40 |
| OverlapRefinery | ~30 |
| Tests (unit) | ~300 |
| Tests (eval) | ~100 |
| **Total** | **~760** |

All pure Ruby, no external dependencies beyond `matrix` stdlib and existing `EmbeddingService`.
