require "test_helper"

class TranscriptSummarizerTest < ActiveSupport::TestCase
  setup do
    @adapter = mock("adapter")
  end

  test "returns transcript as-is when it fits in one chunk" do
    short_transcript = ">> SUPERVISOR CHAN THIS IS A SHORT MEETING." * 100
    assert short_transcript.length < TranscriptSummarizer::CHUNK_TARGET_SIZE

    summarizer = TranscriptSummarizer.new(short_transcript, meeting_title: "Short Meeting", adapter: @adapter)
    result = summarizer.summarize!

    assert_equal short_transcript, result
  end

  test "chunks and summarizes long transcripts" do
    # Build a transcript that will be split into 2+ chunks
    long_transcript = (1..2000).map { |i| ">> SUPERVISOR CHAN ITEM #{i} IS ABOUT HOUSING POLICY AND BUDGET ALLOCATION FOR THE CITY. " }.join("\n")
    assert long_transcript.length > TranscriptSummarizer::CHUNK_TARGET_SIZE

    @adapter.stubs(:chat).returns(
      { content: "Summary of chunk 1: Housing items discussed." },
      { content: "Summary of chunk 2: Budget items discussed." }
    )

    summarizer = TranscriptSummarizer.new(long_transcript, meeting_title: "Long Meeting", adapter: @adapter)
    result = summarizer.summarize!

    assert result.include?("Summary of chunk 1")
    assert result.include?("Summary of chunk 2")
    assert result.include?("---") # chunks joined with separator
  end

  test "chunks at speaker-turn boundaries" do
    # Create a transcript with clear >> boundaries
    segments = 50.times.map { |i| ">> SPEAKER_#{i} " + ("WORD " * 1000) }
    transcript = segments.join("\n")

    @adapter.stubs(:chat).returns({ content: "Summary." })

    summarizer = TranscriptSummarizer.new(transcript, meeting_title: "Test", adapter: @adapter)

    # Access private method to verify chunking behavior
    chunks = summarizer.send(:chunk_transcript)

    # Each chunk should start with >> (except possibly the first if there's preamble)
    chunks.each_with_index do |chunk, i|
      next if i == 0
      assert chunk.start_with?(">> "), "Chunk #{i} should start at a speaker turn"
    end

    # No chunk should exceed the target size by more than one segment
    chunks.each_with_index do |chunk, i|
      assert chunk.length < TranscriptSummarizer::CHUNK_TARGET_SIZE * 2,
        "Chunk #{i} is #{chunk.length} chars, expected under #{TranscriptSummarizer::CHUNK_TARGET_SIZE * 2}"
    end
  end

  test "summarization prompt includes meeting title and part numbers" do
    long_transcript = ">> SPEAKER " + ("WORD " * 20_000)
    long_transcript += "\n>> ANOTHER_SPEAKER " + ("WORD " * 20_000)

    captured_messages = []
    @adapter.stubs(:chat).with { |kwargs|
      captured_messages << kwargs[:messages].first[:content]
      true
    }.returns({ content: "Summary." })

    summarizer = TranscriptSummarizer.new(long_transcript, meeting_title: "BOS Mar 24", adapter: @adapter)
    summarizer.summarize!

    assert captured_messages.any? { |m| m.include?("BOS Mar 24") }
    assert captured_messages.any? { |m| m.include?("part 1 of") }
  end

  test "handles adapter errors gracefully" do
    long_transcript = ">> SPEAKER " + ("WORD " * 20_000) + "\n>> SPEAKER2 " + ("WORD " * 20_000)

    @adapter.stubs(:chat).raises(Timeout::Error.new("LLM timeout"))

    summarizer = TranscriptSummarizer.new(long_transcript, meeting_title: "Test", adapter: @adapter)
    assert_raises(Timeout::Error) { summarizer.summarize! }
  end
end
