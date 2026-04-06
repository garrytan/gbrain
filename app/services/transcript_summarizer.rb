# Summarizes a long meeting transcript into a dense briefing by chunking
# at speaker-turn boundaries and summarizing each chunk.
#
# The summarization prompt preserves all names, numbers, votes, and direct
# quotes. The output is suitable for story extraction (MeetingStoryExtractionService).
#
# Two-pass approach (tested in POC):
#   1. Split ~150K char transcript into ~45K chunks at >> speaker boundaries
#   2. Summarize each chunk via Sonnet (~12K chars per summary)
#   3. Merge into ~40-50K char dense briefing
#
# Usage:
#   summarizer = TranscriptSummarizer.new(transcript, meeting_title: "BOS Mar 24", verbose: true)
#   summary = summarizer.summarize!
#   # => "Supervisor Chan opened with a motion to..." (40-50K chars)
#
class TranscriptSummarizer
  include VerboseLogging

  CHUNK_TARGET_SIZE = 45_000 # chars per chunk

  def initialize(transcript, meeting_title:, adapter: nil, verbose: false)
    @transcript = transcript
    @meeting_title = meeting_title
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Returns a merged summary string. If the transcript is short enough
  # to fit in a single chunk, returns the transcript as-is (no summarization needed).
  def summarize!
    if @transcript.length <= CHUNK_TARGET_SIZE
      log "[TranscriptSummarizer] Transcript fits in one chunk (#{@transcript.length} chars), skipping summarization"
      return @transcript
    end

    chunks = chunk_transcript
    log "[TranscriptSummarizer] Split into #{chunks.length} chunks: #{chunks.map { |c| "#{c.length} chars" }.join(', ')}"

    summaries = chunks.each_with_index.map do |chunk, i|
      log "[TranscriptSummarizer] Summarizing chunk #{i + 1}/#{chunks.length}"
      summary = summarize_chunk(chunk, i + 1, chunks.length)
      log "[TranscriptSummarizer]   → #{summary.length} chars"
      summary
    end

    merged = summaries.join("\n\n---\n\n")
    log "[TranscriptSummarizer] Merged summary: #{merged.length} chars (#{merged.split.length} words)"
    merged
  end

  private

  # Split transcript at >> speaker-turn boundaries, targeting CHUNK_TARGET_SIZE per chunk.
  # Falls back to hard character split if no >> markers exist.
  def chunk_transcript
    chunks = []
    current = ""

    segments = @transcript.split(/(?=>> )/)

    # Fallback: if no >> markers found (single segment = whole transcript), hard split
    if segments.length <= 1 && @transcript.length > CHUNK_TARGET_SIZE
      log "[TranscriptSummarizer] No >> markers found, falling back to hard character split"
      return @transcript.scan(/.{1,#{CHUNK_TARGET_SIZE}}/m)
    end

    segments.each do |seg|
      if current.length + seg.length > CHUNK_TARGET_SIZE && current.length > 10_000
        chunks << current
        current = seg
      else
        current += seg
      end
    end

    chunks << current if current.present?
    chunks
  end

  def summarize_chunk(chunk, part_number, total_parts)
    response = @adapter.chat(
      messages: [{
        role: "user",
        content: <<~PROMPT
          You are summarizing a government meeting transcript for an editorial team.
          This is part #{part_number} of #{total_parts} of "#{@meeting_title}".

          For EVERY substantive item discussed (not procedural), capture:
          - What was discussed/voted on (specific numbers, names, dollar amounts)
          - Who said what (attribute quotes to named speakers)
          - Vote tallies (yes/no/absent, who dissented and why)
          - Any tension, disagreement, or surprising moments
          - Public comment highlights (who spoke, what they said)

          Be DENSE. Include every name, every number, every vote. Do not editorialize.
          This summary will be used by a story-finding AI, so missing details = missed stories.

          Preserve direct quotes verbatim when they are notable or revealing.

          TRANSCRIPT SEGMENT:
          #{chunk}
        PROMPT
      }],
      max_tokens: 4096
    )

    response[:content]
  end
end
