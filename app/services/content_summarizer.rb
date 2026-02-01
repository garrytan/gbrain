# Summarizes long documents (>20k words) using Claude Sonnet
#
# Pipeline:
#   1. Chunk document into ~8k word sections
#   2. Summarize each chunk with Claude Sonnet
#   3. Combine chunk summaries into final summary
#
# Used for: PDFs, articles, video transcripts over threshold
#
# Usage:
#   service = ContentSummarizer.new(content_source, verbose: true)
#   service.summarize!
#
class ContentSummarizer
  include VerboseLogging

  WORD_THRESHOLD = 20_000
  CHUNK_SIZE = 8_000  # words per chunk
  MODEL = "claude-sonnet-4-20250514"

  attr_reader :source, :verbose

  def initialize(source, verbose: false)
    @source = source
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Main entry point - summarizes the document if needed
  def summarize!
    return unless source.needs_summary?

    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - starting"

    content = source.raw_content.to_s
    words = content.split(/\s+/)
    word_count = words.count

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize - word_count=#{word_count}, chunks=#{calculate_chunk_count(word_count)}"
    end

    chunks = chunk_content(content)
    chunk_summaries = summarize_chunks(chunks)

    final_summary = combine_summaries(chunk_summaries)

    source.update!(generated_summary: final_summary)

    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - DONE"
    final_summary
  rescue => e
    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - ERROR: #{e.class}: #{e.message}"
    raise
  end

  private

  def calculate_chunk_count(word_count)
    (word_count.to_f / CHUNK_SIZE).ceil
  end

  def chunk_content(content)
    words = content.split(/\s+/)
    chunks = []

    words.each_slice(CHUNK_SIZE) do |chunk_words|
      chunks << chunk_words.join(" ")
    end

    chunks
  end

  def summarize_chunks(chunks)
    summaries = []

    chunks.each_with_index do |chunk, idx|
      indent do
        log "[ContentSummarizer:ContentSource:#{source.id}].chunk - chunk #{idx + 1}/#{chunks.count}: #{chunk.split(/\s+/).count} words"
      end

      summary = summarize_chunk(chunk, idx + 1, chunks.count)
      summaries << summary

      indent do
        indent do
          log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - response: #{summary.split(/\s+/).count} words"
        end
      end
    end

    summaries
  end

  def summarize_chunk(chunk, chunk_num, total_chunks)
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - calling Sonnet API"
    end

    prompt = build_chunk_prompt(chunk, chunk_num, total_chunks)

    response = anthropic_client.messages(
      model: MODEL,
      max_tokens: 2000,
      messages: [
        { role: "user", content: prompt }
      ]
    )

    response.dig("content", 0, "text") || ""
  rescue => e
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - ERROR: #{e.message}"
    end
    "[Error summarizing chunk #{chunk_num}: #{e.message}]"
  end

  def build_chunk_prompt(chunk, chunk_num, total_chunks)
    <<~PROMPT
      You are summarizing part #{chunk_num} of #{total_chunks} of a document.

      Document type: #{source.source_type}
      #{source.title.present? ? "Title: #{source.title}" : ""}

      Please provide a concise summary of this section, focusing on:
      - Key facts, statistics, and data points
      - Main arguments or findings
      - Important names, organizations, or entities mentioned
      - Any charts, graphs, or visual data described

      Preserve specific numbers and percentages - these are important for accuracy.

      Section content:
      ---
      #{chunk}
      ---

      Summary:
    PROMPT
  end

  def combine_summaries(chunk_summaries)
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - combining #{chunk_summaries.count} chunk summaries"
    end

    combined_input = chunk_summaries.map.with_index do |summary, idx|
      "## Section #{idx + 1}\n#{summary}"
    end.join("\n\n")

    prompt = build_combine_prompt(combined_input)

    response = anthropic_client.messages(
      model: MODEL,
      max_tokens: 4000,
      messages: [
        { role: "user", content: prompt }
      ]
    )

    final = response.dig("content", 0, "text") || chunk_summaries.join("\n\n")

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - final summary: #{final.split(/\s+/).count} words"
    end

    final
  rescue => e
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - ERROR: #{e.message}"
    end
    # Fallback to concatenated summaries
    chunk_summaries.join("\n\n")
  end

  def build_combine_prompt(section_summaries)
    <<~PROMPT
      You have summaries from different sections of a document. Please combine them into a single cohesive summary.

      Document type: #{source.source_type}
      #{source.title.present? ? "Title: #{source.title}" : ""}

      Guidelines:
      - Create a well-organized summary with clear sections
      - Preserve all important facts, statistics, and data points
      - Remove redundancy between sections
      - Highlight key findings and conclusions
      - Keep specific numbers and percentages

      Section summaries:
      ---
      #{section_summaries}
      ---

      Combined summary:
    PROMPT
  end

  def anthropic_client
    @anthropic_client ||= Anthropic::Client.new(
      api_key: Rails.application.credentials.dig(:anthropic, :api_key)
    )
  end
end
