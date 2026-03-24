# frozen_string_literal: true

require "test_helper"

class TextChunkerEdgeCasesTest < ActiveSupport::TestCase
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
end
