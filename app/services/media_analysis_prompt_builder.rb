# Builds system + user prompt for media analysis (extracting newsworthy beats,
# quotes, statistics, sources, and story angles from transcripts/text).
#
# Designed for investigative journalists who need structured extraction.
#
class MediaAnalysisPromptBuilder
  # 180K tokens ~ 135K words ~ 6+ hours of speech
  MAX_TEXT_TOKENS = 180_000

  def initialize(content_media)
    @media = content_media
    @source = content_media.content_source
  end

  def build
    {
      system: system_prompt,
      user_message: user_prompt
    }
  end

  private

  def system_prompt
    <<~SYSTEM
      You are an investigative journalism research assistant. Your role is to analyze media content — transcripts, documents, and visual descriptions — and extract everything a journalist would need for a well-sourced, thoroughly researched story.

      Be thorough, precise, and skeptical. Flag claims that seem unverified. Note contradictions. Identify who said what and when. Distinguish between facts, opinions, and speculation.

      Always respond with valid JSON matching the requested schema. Do not include any text outside the JSON object.
    SYSTEM
  end

  def user_prompt
    sections = []

    # Media info
    sections << media_info_section

    # Research focus (if user provided instructions)
    if @media.research_instructions.present?
      sections << research_focus_section
    end

    # Content (transcript, text, description)
    sections << content_section

    # Metadata context
    sections << metadata_section if has_metadata?

    # Extraction task
    sections << extraction_task_section

    sections.compact.join("\n\n")
  end

  def media_info_section
    parts = ["## Media Information"]
    parts << "- Type: #{@media.media_type}"
    parts << "- Source URL: #{@source&.source_url}" if @source&.source_url
    parts << "- Title: #{@source&.title}" if @source&.title.present? && @source&.title != "Processing..."
    parts.join("\n")
  end

  def research_focus_section
    <<~SECTION
      ## RESEARCH FOCUS

      The researcher has specific instructions for this analysis. Prioritize extraction related to this focus, but don't ignore other significant findings.

      Focus: #{@media.research_instructions}
    SECTION
  end

  def content_section
    text = primary_text
    return nil if text.blank?

    token_count = TokenCounter.count(text)

    # If text exceeds 180K tokens, fall back to generated_summary
    if token_count > MAX_TEXT_TOKENS && @media.generated_summary.present?
      text = @media.generated_summary
      header = "## Content (Summary — original exceeds token limit)"
    else
      header = "## Content (Full Transcript / Text)"
    end

    "#{header}\n\n#{text}"
  end

  def primary_text
    @media.extracted_text.presence || @media.generated_summary.presence
  end

  def metadata_section
    parts = ["## Additional Context"]
    meta = @source&.metadata || {}
    parts << "- Channel: #{meta['channel']}" if meta["channel"].present?
    parts << "- Duration: #{format_duration(meta['duration_seconds'])}" if meta["duration_seconds"]
    parts << "- Published: #{meta['published_at']}" if meta["published_at"].present?

    if @media.visual_description.present?
      parts << "\n### Visual Description\n#{@media.visual_description}"
    end

    parts.join("\n")
  end

  def has_metadata?
    meta = @source&.metadata || {}
    meta["channel"].present? || meta["duration_seconds"].present? ||
      meta["published_at"].present? || @media.visual_description.present?
  end

  def extraction_task_section
    <<~TASK
      ## Extraction Task

      Analyze the content above and return a JSON object with these fields:

      ```json
      {
        "summary": "2-3 sentence summary of the key takeaways",
        "key_beats": [
          {"beat": "What happened", "speaker": "Who said/did it (if known)", "timestamp": "When (if available)"}
        ],
        "statistics": [
          {"stat": "The number or data point", "context": "What it refers to", "source": "Who cited it"}
        ],
        "sources_mentioned": [
          {"name": "Person or organization name", "role": "Their role/title", "affiliation": "Organization"}
        ],
        "direct_quotes": [
          {"quote": "Exact words spoken", "speaker": "Who said it", "context": "What prompted it"}
        ],
        "story_angles": [
          {"angle": "A potential story angle or lead", "why": "Why this is newsworthy", "follow_up": "What a reporter should investigate next"}
        ],
        "notable_claims": [
          {"claim": "The claim made", "speaker": "Who made it", "verifiable": true, "significance": "Why it matters"}
        ]
      }
      ```

      Each array should have at least 1 item if the content supports it. Return empty arrays for categories with no relevant content. Prioritize accuracy over quantity.
    TASK
  end

  def format_duration(seconds)
    return nil unless seconds
    seconds = seconds.to_i
    hours = seconds / 3600
    minutes = (seconds % 3600) / 60
    secs = seconds % 60
    if hours > 0
      "#{hours}h #{minutes}m"
    else
      "#{minutes}m #{secs}s"
    end
  end
end
