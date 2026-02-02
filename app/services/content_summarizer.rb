# Summarizes long documents (>10k words) using Claude Sonnet
#
# Pipeline:
#   1. Truncate to max 200k tokens if needed
#   2. Chunk document into ~8k word sections
#   3. Summarize each chunk with Claude Sonnet (preserving verbatim quotes)
#   4. Combine chunk summaries into final summary with {{verbatim:}} tags
#
# Output format includes {{verbatim: "..."}} tags for quotable content:
#   - Anecdotes & visceral stories
#   - Specific statistics (especially surprising/significant)
#   - Interesting/unusual/clickbait elements
#   - Key arguments & conclusions
#
# Used for: PDFs, articles, video transcripts over threshold
#
# Usage:
#   service = ContentSummarizer.new(content_source, verbose: true)
#   service.summarize!
#
#   # With bundle context for relevance-aware summarization:
#   service = ContentSummarizer.new(content_source, bundle_context: "California wealth tax debate")
#   service.summarize!
#
class ContentSummarizer
  include VerboseLogging

  CHUNK_SIZE = 8_000  # words per chunk
  MODEL = "claude-sonnet-4-20250514"

  # Access thresholds from constants - fall back to defaults if not configured
  def self.word_threshold
    AppConstants.word_threshold_for_summary || 10_000
  end

  def self.max_input_tokens
    AppConstants.max_llm_tokens || 200_000
  end

  def self.max_input_chars
    max_input_tokens * 4  # Rough estimate: 4 chars per token
  end

  # Cost estimates (as of Jan 2026)
  COST_PER_INPUT_TOKEN = 0.003 / 1000   # $3 per million input tokens
  COST_PER_OUTPUT_TOKEN = 0.015 / 1000  # $15 per million output tokens

  attr_reader :source, :verbose, :bundle_context

  def initialize(source, verbose: false, bundle_context: nil)
    @source = source
    @verbose = verbose
    @bundle_context = bundle_context
    @total_input_tokens = 0
    @total_output_tokens = 0
    self.verbose_logging = verbose
  end

  # Main entry point - summarizes the document if needed
  def summarize!
    return unless source.needs_summary?

    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - starting"

    content = source.raw_content.to_s

    # Truncate if over max token limit
    max_chars = self.class.max_input_chars
    max_tokens = self.class.max_input_tokens
    if content.length > max_chars
      original_length = content.length
      content = truncate_for_llm(content, max_chars, max_tokens)
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize - TRUNCATED from #{original_length} to #{content.length} chars (max #{max_tokens} tokens)"
      Sentry.capture_message("ContentSummarizer input truncated", extra: {
        content_source_id: source.id,
        original_chars: original_length,
        truncated_chars: content.length,
        max_tokens: max_tokens
      }) if defined?(Sentry)
    end

    words = content.split(/\s+/)
    word_count = words.count

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize - word_count=#{word_count}, chunks=#{calculate_chunk_count(word_count)}"
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize - bundle_context=#{bundle_context}" if bundle_context.present?
    end

    chunks = chunk_content(content)
    chunk_summaries = summarize_chunks(chunks)

    final_summary = combine_summaries(chunk_summaries)

    source.update!(generated_summary: final_summary)

    # Log cost estimates
    log_cost_summary

    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - DONE"
    final_summary
  rescue => e
    log "[ContentSummarizer:ContentSource:#{source.id}].summarize - ERROR: #{e.class}: #{e.message}"
    raise
  end

  private

  def truncate_for_llm(text, max_chars, max_tokens)
    text[0...max_chars] + "\n\n[TRUNCATED - content exceeded #{max_tokens} tokens]"
  end

  def log_cost_summary
    estimated_cost = (@total_input_tokens * COST_PER_INPUT_TOKEN) + (@total_output_tokens * COST_PER_OUTPUT_TOKEN)
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].cost - input_tokens=#{@total_input_tokens}, output_tokens=#{@total_output_tokens}, estimated_cost=$#{'%.4f' % estimated_cost}"
    end
  end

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

    response = anthropic_client.messages.create(
      model: MODEL,
      max_tokens: 3000,
      messages: [
        { role: "user", content: prompt }
      ]
    )

    # Track token usage for cost estimates
    usage = response["usage"] || {}
    @total_input_tokens += usage["input_tokens"].to_i
    @total_output_tokens += usage["output_tokens"].to_i

    response.dig("content", 0, "text") || ""
  rescue => e
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - ERROR: #{e.message}"
    end
    "[Error summarizing chunk #{chunk_num}: #{e.message}]"
  end

  def build_chunk_prompt(chunk, chunk_num, total_chunks)
    context_hint = bundle_context.present? ? "\nContext: This content relates to #{bundle_context}. Prioritize content relevant to this topic.\n" : ""

    <<~PROMPT
      You are summarizing part #{chunk_num} of #{total_chunks} of a document.

      Document type: #{source.source_type}
      #{source.title.present? ? "Title: #{source.title}" : ""}#{context_hint}

      ## Your Task

      Create a summary that preserves the BEST content for blog post generation. Focus on:

      1. **Anecdotes & visceral stories** - Personal experiences that make readers feel something
      2. **Specific statistics** - Numbers that surprise, shock, or prove a point
      3. **Interesting/unusual elements** - Things that would make someone click or share
      4. **Key arguments & conclusions** - The core thesis and supporting evidence
      5. **Direct quotes from notable figures** - Founders, politicians, experts

      ## Output Format

      Use `{{verbatim: "exact quote here"}}` tags to mark content that MUST be preserved word-for-word.
      Add speaker attribution after the tag when known: `{{verbatim: "quote"}} - Speaker Name`

      **What to mark as verbatim:**
      - Memorable quotes that would work as pull quotes
      - Statistics with specific numbers ("73% of founders", "$47 million in taxes")
      - Vivid anecdotes or stories
      - Controversial or provocative statements
      - Key conclusions or thesis statements

      **What NOT to mark as verbatim:**
      - General background information
      - Transitions or filler content
      - Repetitive points
      - Technical details that can be paraphrased

      ## Example Output

      The interview covers Prop C's impact on tech founders...

      {{verbatim: "If this passes, I'd owe $47 million in taxes on stock I can't sell."}} - Tony Xu

      The proposal would affect a small percentage of Californians:
      - {{verbatim: "The tax would affect 0.1% of Californians but generate $22 billion annually"}}

      Key arguments against the measure focus on...

      Section content:
      ---
      #{chunk}
      ---

      Summary with verbatim tags:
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

    response = anthropic_client.messages.create(
      model: MODEL,
      max_tokens: 6000,
      messages: [
        { role: "user", content: prompt }
      ]
    )

    # Track token usage for cost estimates
    usage = response["usage"] || {}
    @total_input_tokens += usage["input_tokens"].to_i
    @total_output_tokens += usage["output_tokens"].to_i

    final = response.dig("content", 0, "text") || chunk_summaries.join("\n\n")

    # Count verbatim tags
    verbatim_count = final.scan(/\{\{verbatim:/).count

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - final summary: #{final.split(/\s+/).count} words, #{verbatim_count} verbatim quotes"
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
    context_hint = bundle_context.present? ? "\nContext: This content relates to #{bundle_context}. Prioritize content relevant to this topic.\n" : ""

    <<~PROMPT
      You have summaries from different sections of a document. Combine them into a single cohesive summary optimized for blog post generation.

      Document type: #{source.source_type}
      #{source.title.present? ? "Title: #{source.title}" : ""}#{context_hint}

      ## Guidelines

      1. **Preserve ALL {{verbatim:}} tags** - These are the most valuable content. Keep them exactly as written.
      2. **De-duplicate** - If the same quote appears in multiple sections, keep only one instance.
      3. **Organize by theme** - Group related content together.
      4. **Add new verbatim tags** if you identify additional quotable content that was missed.
      5. **Prioritize by impact:**
         - Most shocking/surprising statistics first
         - Most memorable quotes from notable figures
         - Most vivid anecdotes and stories
         - Key conclusions and thesis statements

      ## Output Structure

      Organize your output like this:

      ```
      ## Key Quotes & Statistics

      {{verbatim: "..."}} - Speaker Name
      {{verbatim: "..."}}

      ## Main Narrative

      Summary of the core argument with embedded verbatim tags...

      ## Supporting Details

      Additional context and background...
      ```

      ## Quality Check

      A good summary should have:
      - 5-15 verbatim tags (depending on document length)
      - Mix of quotes, statistics, and anecdotes
      - Clear attribution for quotes when speaker is known
      - No redundant content

      Section summaries:
      ---
      #{section_summaries}
      ---

      Combined summary with verbatim tags:
    PROMPT
  end

  def anthropic_client
    @anthropic_client ||= Anthropic::Client.new(
      api_key: Rails.application.credentials.dig(:anthropic, :api_key)
    )
  end
end
