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
  MODEL = AnthropicAdapter::MODEL_SONNET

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

  # Main entry point - summarizes the document if needed and saves to source
  def summarize!
    return unless source.needs_summary?

    log "[ContentSummarizer:#{source.class}:#{source.id}].summarize - starting"

    final_summary = generate_summary

    source.update!(generated_summary: final_summary) if source.respond_to?(:update!)

    # Log cost estimates
    log_cost_summary

    log "[ContentSummarizer:#{source.class}:#{source.id}].summarize - DONE"
    final_summary
  rescue => e
    log "[ContentSummarizer:#{source.class}:#{source.id}].summarize - ERROR: #{e.class}: #{e.message}"
    raise
  end

  # Validates that a generated summary is usable (not garbled LLM output).
  # Used by ContentSource#has_valid_summary? and ContentMedia#displayable_transcript.
  def self.valid_summary?(text)
    return false unless text.present?
    return false if text.include?("[Error summarizing chunk")
    return false if text.include?("wrong number of arguments")
    return false if text.include?("not included in your message")
    return false if text.include?("were empty/blank")
    return false if text.include?("were left blank")
    return false if text.length < 100
    true
  end

  # Returns summary without saving to source (for ContentMedia duck-type usage)
  def generate_summary
    content = source.ai_readable_content.to_s
    return nil if content.blank?

    # Truncate if over max token limit
    max_chars = self.class.max_input_chars
    max_tokens = self.class.max_input_tokens
    if content.length > max_chars
      original_length = content.length
      content = truncate_for_llm(content, max_chars, max_tokens)
      log "[ContentSummarizer:#{source.class}:#{source.id}].generate_summary - TRUNCATED from #{original_length} to #{content.length} chars (max #{max_tokens} tokens)"
      Sentry.capture_message("ContentSummarizer input truncated", extra: {
        source_class: source.class.name,
        source_id: source.id,
        original_chars: original_length,
        truncated_chars: content.length,
        max_tokens: max_tokens
      }) if defined?(Sentry)
    end

    words = content.split(/\s+/)
    word_count = words.count

    indent do
      log "[ContentSummarizer:#{source.class}:#{source.id}].generate_summary - word_count=#{word_count}, chunks=#{calculate_chunk_count(word_count)}"
      log "[ContentSummarizer:#{source.class}:#{source.id}].generate_summary - bundle_context=#{bundle_context}" if bundle_context.present?
    end

    chunks = chunk_content(content)
    chunk_summaries = summarize_chunks(chunks)

    combine_summaries(chunk_summaries)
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
    TextChunker.chunk(content, chunk_size: CHUNK_SIZE, chunk_overlap: 0)
  end

  def summarize_chunks(chunks)
    summaries = []
    errors = []
    total_start = Time.current

    chunks.each_with_index do |chunk, idx|
      chunk_start = Time.current
      indent do
        log "[ContentSummarizer:ContentSource:#{source.id}].chunk #{idx + 1}/#{chunks.count} - #{chunk.split(/\s+/).count} words, #{chunk.length} chars"
      end

      begin
        summary = summarize_chunk(chunk, idx + 1, chunks.count)
        summaries << summary

        chunk_elapsed = (Time.current - chunk_start).round(1)
        indent do
          indent do
            log "[ContentSummarizer:ContentSource:#{source.id}].chunk #{idx + 1}/#{chunks.count} - done in #{chunk_elapsed}s, response: #{summary.split(/\s+/).count} words"
          end
        end
      rescue => e
        errors << { chunk: idx + 1, error: e.message }
        indent do
          log "[ContentSummarizer:ContentSource:#{source.id}].chunk #{idx + 1}/#{chunks.count} - ERROR: #{e.class}: #{e.message}", level: :error
        end
      end
    end

    total_elapsed = (Time.current - total_start).round(1)
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunks - #{summaries.count}/#{chunks.count} chunks done in #{total_elapsed}s (#{errors.count} errors)"
    end

    # If all chunks failed, raise an error - don't save garbage
    if summaries.empty? && errors.any?
      raise "All #{chunks.count} chunks failed to summarize: #{errors.first[:error]}"
    end

    summaries
  end

  def summarize_chunk(chunk, chunk_num, total_chunks)
    prompt = build_chunk_prompt(chunk, chunk_num, total_chunks)

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - calling Sonnet API (#{chunk.length} chars)"
      if verbose
        log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - PROMPT:"
        log prompt
        log "--- END PROMPT (#{prompt.length} chars) ---"
      end
    end

    start_time = Time.current
    response = anthropic_client.messages.create(
      model: MODEL,
      max_tokens: 3000,
      messages: [
        { role: "user", content: prompt }
      ]
    )
    elapsed = (Time.current - start_time).round(1)

    track_usage(response)
    text = extract_text(response)

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - API call took #{elapsed}s"
      if verbose
        log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - RESPONSE:"
        log text
        log "--- END RESPONSE (#{text.length} chars) ---"
      end
    end

    text
  rescue => e
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].summarize_chunk - ERROR: #{e.class}: #{e.message}"
      log e.backtrace.first(3).join("\n") if verbose
    end
    # Re-raise the error - let summarize_chunks handle it
    raise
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

      Use `{{verbatim: "exact quote"}}` tags to mark content that MUST be preserved word-for-word.

      **IMPORTANT: The `source:` field is for PEOPLE only (who said the quote):**
      - For quotes by PEOPLE, add source field with name and title:
        `{{verbatim: "quote", source: "Person Name, Title"}}`
      - For STATISTICS or article findings, NO source field needed:
        `{{verbatim: "73% of millennials cannot afford a home"}}`

      Statistics and article quotes will be attributed to the publication/organization later.

      **What to mark as verbatim:**
      - Memorable quotes from named speakers (founders, politicians, experts)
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

      {{verbatim: "If this passes, I'd owe $47 million in taxes on stock I can't sell.", source: "Tony Xu, CEO of DoorDash"}}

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

    indent do
      if verbose
        log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - PROMPT:"
        log prompt
        log "--- END PROMPT (#{prompt.length} chars) ---"
      end
    end

    start_time = Time.current
    response = anthropic_client.messages.create(
      model: MODEL,
      max_tokens: 6000,
      messages: [
        { role: "user", content: prompt }
      ]
    )
    elapsed = (Time.current - start_time).round(1)

    track_usage(response)
    final = extract_text(response) || chunk_summaries.join("\n\n")

    # Count verbatim tags
    verbatim_count = final.scan(/\{\{verbatim:/).count

    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - API call took #{elapsed}s"
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - final summary: #{final.split(/\s+/).count} words, #{verbatim_count} verbatim quotes"
      if verbose
        log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - RESPONSE:"
        log final
        log "--- END RESPONSE (#{final.length} chars) ---"
      end
    end

    final
  rescue => e
    indent do
      log "[ContentSummarizer:ContentSource:#{source.id}].combine_summaries - ERROR: #{e.class}: #{e.message}"
      log e.backtrace.first(3).join("\n") if verbose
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

      ## Verbatim Tag Format

      **The `source:` field is for PEOPLE only:**
      - Person quotes: `{{verbatim: "quote", source: "Person Name, Title"}}`
      - Statistics/findings: `{{verbatim: "73% of residents oppose..."}}` (no source field)

      Statistics and article findings will be attributed to the publication later - don't add source field.

      ## Output Structure

      Organize your output like this:

      ```
      ## Key Quotes & Statistics

      {{verbatim: "quote from a person", source: "Speaker Name, Title"}}
      {{verbatim: "a statistic or finding"}}

      ## Main Narrative

      Summary of the core argument with embedded verbatim tags...

      ## Supporting Details

      Additional context and background...
      ```

      ## Quality Check

      A good summary should have:
      - 5-15 verbatim tags (depending on document length)
      - Mix of quotes (with source: for people) and statistics (without source:)
      - Person quotes include name AND title/role in source field
      - No redundant content

      Section summaries:
      ---
      #{section_summaries}
      ---

      Combined summary with verbatim tags:
    PROMPT
  end

  # Extract text from Anthropic API response
  # Handles both object responses (Anthropic::Models::Message) and hash mocks in tests
  def extract_text(response)
    if response.respond_to?(:content)
      # Real API response - object with methods
      text_blocks = response.content.select { |c| c.type.to_s == "text" }
      text_blocks.map(&:text).join
    elsif response.is_a?(Hash)
      # Mock response in tests - hash with symbol or string keys
      response.dig(:content, 0, :text) ||
        response.dig("content", 0, "text") ||
        ""
    else
      ""
    end
  end

  # Track token usage from Anthropic API response
  # Handles both object responses and hash mocks in tests
  def track_usage(response)
    if response.respond_to?(:usage) && response.usage
      # Real API response
      @total_input_tokens += response.usage.input_tokens.to_i
      @total_output_tokens += response.usage.output_tokens.to_i
    elsif response.is_a?(Hash)
      # Mock response in tests
      usage = response[:usage] || response["usage"] || {}
      @total_input_tokens += (usage[:input_tokens] || usage["input_tokens"]).to_i
      @total_output_tokens += (usage[:output_tokens] || usage["output_tokens"]).to_i
    end
  end

  def anthropic_client
    @anthropic_client ||= Anthropic::Client.new(
      api_key: Rails.application.credentials.dig(:anthropic, :api_key)
    )
  end
end
