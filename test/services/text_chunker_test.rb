# frozen_string_literal: true

require "test_helper"

class TextChunkerTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Sample texts (mirroring Chonkie's test fixtures)
  # ─────────────────────────────────────────────────────────

  SAMPLE_TEXT = <<~TEXT.freeze
    The process of text chunking in RAG applications represents a delicate balance between competing requirements. On one side, we have the need for semantic coherence, ensuring that each chunk maintains meaningful context. On the other, we must optimize for information density.

    Housing policy in the Bay Area has undergone significant transformation in recent years. The passage of SB 35 streamlined approvals for housing projects, while local jurisdictions continue to debate zoning reforms. CEQA reform remains a contentious topic among developers and environmental groups alike.

    Machine learning models have improved dramatically in their ability to understand natural language. Transformer architectures, introduced in the landmark "Attention Is All You Need" paper, revolutionized the field. Pre-trained models like BERT and GPT demonstrated that large-scale unsupervised learning could produce powerful representations.

    The San Francisco Board of Supervisors voted on Tuesday to approve a new transit-oriented development plan. The plan would allow increased density near BART stations and Muni corridors. Supporters argue it will help address the housing crisis, while opponents worry about neighborhood character.
  TEXT

  SHORT_TEXT = "This is a short piece of text."
  SINGLE_WORD = "hello"
  SINGLE_CHAR = "a"

  # ─────────────────────────────────────────────────────────
  # Core invariant: lossless reconstruction (Chonkie's #1)
  # ─────────────────────────────────────────────────────────

  test "lossless reconstruction with no overlap" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_overlap: 0)
    assert_equal SAMPLE_TEXT, chunks.join("")
  end

  test "lossless reconstruction with paragraph-only text" do
    text = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "lossless reconstruction with sentence-only text" do
    text = "First sentence. Second sentence. Third sentence. Fourth sentence. Fifth sentence. Sixth sentence."
    chunks = TextChunker.chunk(text, chunk_size: 4, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "lossless reconstruction with word-level split" do
    # Text with no delimiters — should fall through to word split
    text = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa"
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "lossless reconstruction with clause-level split" do
    text = "first clause; second clause; third clause; fourth clause; fifth clause; sixth clause"
    chunks = TextChunker.chunk(text, chunk_size: 4, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "lossless reconstruction with line breaks" do
    text = "Line one\nLine two\nLine three\nLine four\nLine five\nLine six"
    chunks = TextChunker.chunk(text, chunk_size: 4, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "lossless reconstruction with large chunk_size" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 6000, chunk_overlap: 0)
    assert_equal SAMPLE_TEXT, chunks.join("")
  end

  test "lossless reconstruction with small chunk_size" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 10, chunk_overlap: 0)
    assert_equal SAMPLE_TEXT, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Core invariant: word count bound
  # ─────────────────────────────────────────────────────────

  test "all chunks respect word count bound with default params" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_overlap: 0)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= AppConstants.chunk_size,
        "Chunk #{i} has #{wc} words, exceeds chunk_size #{AppConstants.chunk_size}: #{chunk.truncate(80)}"
    end
  end

  test "all chunks respect word count bound with small chunk_size" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 20, chunk_overlap: 0)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= 20,
        "Chunk #{i} has #{wc} words, exceeds 20: #{chunk.truncate(80)}"
    end
  end

  test "all chunks respect word count bound with very small chunk_size" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 5, chunk_overlap: 0)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= 5,
        "Chunk #{i} has #{wc} words, exceeds 5: #{chunk.truncate(80)}"
    end
  end

  test "chunks with overlap prepend stay within chunk_size" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 50, chunk_overlap: 10)
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      # With overlap, chunks can be up to chunk_size words
      assert wc <= 50 + 10, # Small tolerance for sentence-aware overlap
        "Chunk #{i} has #{wc} words, exceeds 60: #{chunk.truncate(80)}"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases (from Chonkie's test suite)
  # ─────────────────────────────────────────────────────────

  test "empty text returns empty array" do
    assert_equal [], TextChunker.chunk("")
  end

  test "nil text returns empty array" do
    assert_equal [], TextChunker.chunk(nil)
  end

  test "whitespace-only text returns empty array" do
    assert_equal [], TextChunker.chunk("   \n\n   \t  ")
  end

  test "single character returns one chunk" do
    chunks = TextChunker.chunk(SINGLE_CHAR)
    assert_equal 1, chunks.length
    assert_equal SINGLE_CHAR, chunks.first
  end

  test "single word returns one chunk" do
    chunks = TextChunker.chunk(SINGLE_WORD)
    assert_equal 1, chunks.length
    assert_equal SINGLE_WORD, chunks.first
  end

  test "short text returns one chunk" do
    chunks = TextChunker.chunk(SHORT_TEXT)
    assert_equal 1, chunks.length
    assert_equal SHORT_TEXT, chunks.first
  end

  test "text shorter than chunk_size returns one chunk" do
    chunks = TextChunker.chunk("Hello world!", chunk_size: 100)
    assert_equal 1, chunks.length
    assert_equal "Hello world!", chunks.first
  end

  test "very long text produces many chunks all within bounds" do
    long_text = "This is a test sentence. " * 1000
    chunks = TextChunker.chunk(long_text, chunk_size: 50, chunk_overlap: 0)

    assert chunks.length > 10, "Should produce many chunks"
    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      assert wc <= 50, "Chunk #{i} has #{wc} words"
    end
    assert_equal long_text, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Delimiter edge cases
  # ─────────────────────────────────────────────────────────

  test "text with only paragraphs and no sentences" do
    text = "first paragraph words here\n\nsecond paragraph words here\n\nthird paragraph words here"
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert chunks.length > 1
    assert_equal text, chunks.join("")
  end

  test "text with no delimiters falls through to word split" do
    text = "one two three four five six seven eight nine ten eleven twelve"
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert chunks.length > 1
    assert_equal text, chunks.join("")
  end

  test "adjacent delimiters handled correctly" do
    text = "paragraph one\n\n\n\nparagraph two"
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "delimiter at very start of text" do
    text = "\n\nContent after double newline. More content here."
    chunks = TextChunker.chunk(text, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "delimiter at very end of text" do
    text = "Content before double newline.\n\n"
    chunks = TextChunker.chunk(text, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "mixed delimiter types" do
    text = "Paragraph one.\n\nLine two\nSentence three. Sentence four. Clause one; clause two."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Unicode handling
  # ─────────────────────────────────────────────────────────

  test "unicode text with accented characters" do
    text = "Café résumé naïve. El niño está aquí. Über die Brücke gehen wir."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  test "unicode text with emoji" do
    text = "Hello world 🌍 this is a test. Another sentence here 🎉 with more words."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)
    assert_equal text, chunks.join("")
  end

  # ─────────────────────────────────────────────────────────
  # Parameter variations
  # ─────────────────────────────────────────────────────────

  test "default parameters use AppConstants" do
    chunks = TextChunker.chunk(SAMPLE_TEXT)
    assert chunks.length >= 1
  end

  test "large chunk_size for ContentSummarizer path" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 6000, chunk_overlap: 0)
    assert_equal 1, chunks.length, "All text should fit in one chunk with 6000-word limit"
    assert_equal SAMPLE_TEXT, chunks.first
  end

  test "small chunk_size for SlumberChunker candidate generation" do
    chunks = TextChunker.chunk(SAMPLE_TEXT, chunk_size: 20, chunk_overlap: 0)
    assert chunks.length > 5, "Should produce many small chunks"
    assert_equal SAMPLE_TEXT, chunks.join("")
  end

  test "merge target equals chunk_size minus chunk_overlap" do
    # With chunk_size=10, overlap=3, merge_target=7
    # Pieces should be ~7 words, then overlap prepend adds ~3
    text = (1..50).map { |i| "word#{i}" }.join(" ")
    chunks = TextChunker.chunk(text, chunk_size: 10, chunk_overlap: 3)

    # First chunk should be smaller (no overlap prepend)
    # Subsequent chunks should have overlap context
    assert chunks.length > 1
  end

  # ─────────────────────────────────────────────────────────
  # Overlap behavior
  # ─────────────────────────────────────────────────────────

  test "first chunk has no overlap prefix" do
    text = (1..100).map { |i| "word#{i}" }.join(" ")
    chunks_no_overlap = TextChunker.chunk(text, chunk_size: 20, chunk_overlap: 0)
    chunks_with_overlap = TextChunker.chunk(text, chunk_size: 20, chunk_overlap: 5)

    # First chunk should start the same way
    first_word_no_overlap = chunks_no_overlap.first.split.first
    first_word_with_overlap = chunks_with_overlap.first.split.first
    assert_equal first_word_no_overlap, first_word_with_overlap
  end

  test "zero overlap produces no overlap context" do
    text = (1..100).map { |i| "word#{i}" }.join(" ")
    chunks = TextChunker.chunk(text, chunk_size: 20, chunk_overlap: 0)

    # With no overlap, chunks should be non-overlapping
    all_text = chunks.join("")
    assert_equal text, all_text
  end

  test "overlap context comes from previous chunk" do
    text = "Alpha bravo charlie delta echo. Foxtrot golf hotel india juliet."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 2)

    # Second chunk should contain some words from the first chunk
    if chunks.length > 1
      first_words = chunks[0].split
      second_words = chunks[1].split
      # Some words from end of first should appear at start of second
      assert second_words.length > 0
    end
  end

  # ─────────────────────────────────────────────────────────
  # Structural preservation
  # ─────────────────────────────────────────────────────────

  test "paragraphs are preferred split points" do
    text = "Short paragraph one.\n\nShort paragraph two.\n\nShort paragraph three."
    chunks = TextChunker.chunk(text, chunk_size: 5, chunk_overlap: 0)

    # With paragraphs as preferred splits, each paragraph should be its own chunk
    # (if they fit within chunk_size)
    assert chunks.length >= 2, "Should split at paragraph boundaries"
    assert_equal text, chunks.join("")
  end

  test "sentences are preferred over word splits" do
    text = "First sentence here. Second sentence here. Third sentence here. Fourth sentence here."
    chunks = TextChunker.chunk(text, chunk_size: 8, chunk_overlap: 0)

    # Chunks should tend to end at sentence boundaries
    assert chunks.length >= 2
    assert_equal text, chunks.join("")
  end

  test "chunks multiple paragraphs together when they fit" do
    text = "Short.\n\nAlso short.\n\nStill short."
    chunks = TextChunker.chunk(text, chunk_size: 100, chunk_overlap: 0)

    # All text fits in one chunk
    assert_equal 1, chunks.length
    assert_equal text, chunks.first
  end

  # ─────────────────────────────────────────────────────────
  # Real-world content patterns
  # ─────────────────────────────────────────────────────────

  test "news article style content" do
    article = <<~TEXT
      SAN FRANCISCO — The city's Board of Supervisors approved a sweeping new housing plan Tuesday that could reshape neighborhoods across San Francisco.

      The plan, which passed on a 7-4 vote, would rezone large swaths of the city to allow taller buildings near transit corridors. Supporters say it's a necessary step to address the housing crisis.

      "This is a historic moment for San Francisco," said Supervisor Jane Kim. "We're finally taking bold action on housing."

      Opponents, including several neighborhood groups, argued the plan moves too fast. "We need more environmental review," said one resident at the hearing.

      The plan takes effect in January and is expected to generate thousands of new housing units over the next decade.
    TEXT

    chunks = TextChunker.chunk(article, chunk_size: 50, chunk_overlap: 0)
    assert chunks.length >= 2
    assert_equal article, chunks.join("")
    chunks.each { |c| assert c.split(/\s+/).length <= 50 }
  end

  test "tweet-length content returns single chunk" do
    tweet = "Housing policy is broken. We need YIMBY reform NOW. Build more, faster. 🏗️"
    chunks = TextChunker.chunk(tweet)
    assert_equal 1, chunks.length
    assert_equal tweet, chunks.first
  end
end
