# Analyzes media content using LLM to extract newsworthy beats, quotes,
# statistics, sources, and story angles.
#
# Usage:
#   MediaAnalysisService.analyze!(content_media)
#   MediaAnalysisService.analyze!(content_media, verbose: true)
#
class MediaAnalysisService
  def self.analyze!(content_media, verbose: false)
    new(content_media, verbose: verbose).analyze!
  end

  def initialize(content_media, verbose: false)
    @media = content_media
    @verbose = verbose
  end

  def analyze!
    # Guard: skip if no text content
    unless has_analyzable_content?
      Rails.logger.info "[MediaAnalysis] Skipping media #{@media.id} — no text content"
      return nil
    end

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)

    # Build prompt
    prompt = MediaAnalysisPromptBuilder.new(@media).build

    if @verbose
      Rails.logger.info "[MediaAnalysis] Prompt length: #{prompt[:user_message].length} chars"
      Rails.logger.info "[MediaAnalysis] Estimated tokens: #{TokenCounter.count(prompt[:user_message])}"
    end

    # Call LLM (Sonnet for cost-efficiency on extraction tasks)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      messages: [{ role: "user", content: prompt[:user_message] }],
      system: prompt[:system],
      max_tokens: 8192
    )

    duration = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
    Rails.logger.info "[MediaAnalysis] Response received in #{duration}ms, length: #{response[:content]&.length}"

    # Parse JSON response
    analysis = parse_json_response(response[:content])

    # Save to media
    @media.analysis_data = analysis
    @media.analysis_completed_at = Time.current
    @media.save!

    if @verbose
      Rails.logger.info "[MediaAnalysis] Analysis saved for media #{@media.id}"
      Rails.logger.info "[MediaAnalysis] Keys: #{analysis.keys.join(', ')}" if analysis.is_a?(Hash)
    end

    analysis
  rescue Faraday::TimeoutError, Faraday::TooManyRequestsError => e
    # Let the job handle retries for transient errors
    raise
  rescue Faraday::ClientError => e
    # Anthropic 400 (context overflow, etc.) — log and store error
    Rails.logger.error "[MediaAnalysis] Anthropic error for media #{@media.id}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)

    @media.analysis_data = { "error" => "api_error", "message" => e.message.truncate(500) }
    @media.save!
    nil
  end

  private

  def has_analyzable_content?
    @media.extracted_text.present? || @media.generated_summary.present? || @media.visual_description.present?
  end

  def parse_json_response(content)
    return { "error" => "empty_response" } if content.blank?

    # Strip markdown code blocks if present
    cleaned = content.gsub(/\A\s*```(?:json)?\s*\n?/, "").gsub(/\n?\s*```\s*\z/, "")

    begin
      JSON.parse(cleaned)
    rescue JSON::ParserError
      # Regex fallback: extract first JSON object
      if (match = content.match(/\{[\s\S]*\}/))
        begin
          JSON.parse(match[0])
        rescue JSON::ParserError
          Rails.logger.error "[MediaAnalysis] JSON parse failed for media #{@media.id}"
          { "error" => "parse_failed", "raw_response" => content.truncate(2000) }
        end
      else
        { "error" => "parse_failed", "raw_response" => content.truncate(2000) }
      end
    end
  end
end
