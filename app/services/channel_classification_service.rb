# Classifies @garrytan content into channels using two-pass approach:
# 1. Keyword matching (fast, free)
# 2. LLM fallback with Haiku (cheap, ~$0.002/bundle)
#
# Usage:
#   ChannelClassificationService.new.classify_all      # Batch classify unclassified
#   ChannelClassificationService.new.classify_bundle(bundle)  # Single bundle
#
# Stop gracefully: touch tmp/.kill.classifier
class ChannelClassificationService
  include GracefulShutdown

  MODEL_HAIKU = "claude-3-5-haiku-20241022"

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a content classifier for Garry's List, a civic engagement platform focused on San Francisco and Bay Area politics.

    Your job: Classify tweets into one or more issue channels.

    CHANNELS (use the exact name):
    - business_taxes: Business taxes, Prop M, CEO tax, gross receipts, downtown recovery
    - housing: Housing policy, YIMBY/NIMBY, zoning, building permits, rent control
    - public_safety: Crime, police, SFPD, theft, robbery, law enforcement
    - homelessness: Homelessness, fentanyl, drug treatment, recovery, shelters
    - merit_excellence: American dream, meritocracy, academic excellence, SAT, gifted programs
    - sf_politicians: SF Board of Supervisors, SF Mayor, local officials
    - state_politicians: Governor, state assembly/senate, Sacramento
    - federal_politicians: Congress, federal elected officials
    - immigration: H1B, skilled immigration, visas, immigrant founders
    - tech_antitrust: Antitrust, mergers, FTC, monopolies
    - state_capacity: Government efficiency, bureaucracy, waste, fraud, corruption, DOGE
    - elections: Elections, voting, ballot measures, campaign finance
    - sf_propositions: SF-specific ballot propositions
    - ca_propositions: California statewide propositions
    - tech_regulation: AI regulation, SB 1047, tech policy
    - transit: BART, Muni, transit safety, transportation
    - wealth_taxes: Wealth tax, billionaire tax, exit tax, unrealized gains
    - fiscal: Budgets, deficits, pensions, government spending
    - criminal_justice: District Attorney, prosecution, diversion, criminal justice reform
    - small_business: Small business, storefronts, local commerce, permits
    - media_narrative: Media coverage, journalism, narrative framing
    - uncategorized: ONLY use if absolutely nothing else fits

    RULES:
    1. Choose 1-3 most relevant channels (prefer fewer)
    2. Use exact channel names from the list above
    3. If content fits multiple channels well, include all that apply
    4. Only use "uncategorized" as a last resort

    RESPONSE FORMAT:
    Return ONLY valid JSON:
    {
      "channels": ["channel_name_1", "channel_name_2"],
      "reasoning": "<brief 10-20 word explanation>"
    }
  PROMPT

  attr_reader :verbose, :stats

  def initialize(verbose: true)
    @verbose = verbose
    @stats = { keyword: 0, llm: 0, uncategorized: 0, skipped: 0, errors: 0 }
    @log_file = nil
    @start_time = nil
  end

  def kill_file_name
    "classifier"
  end

  # Classify a single bundle (real-time use)
  def classify_bundle(bundle)
    return nil unless bundle&.root_content_source

    source = bundle.root_content_source
    return nil if source.classified_at.present?

    text = build_classification_text(bundle)
    classify_source(source, text)
  end

  # Batch classify all unclassified @garrytan bundles
  def classify_all
    cleanup_kill_file
    @start_time = Time.current
    setup_log_file

    bundles = unclassified_garry_bundles
    total = bundles.count

    log "[Classifier] Starting classification of #{total} bundles"
    log "[Classifier] #{kill_file_instructions}"

    bundles.find_each.with_index do |bundle, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: index, remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      classify_bundle_with_progress(bundle, index, total)
    end

    log_final_stats(total)
    @stats
  ensure
    close_log_file
  end

  private

  def unclassified_garry_bundles
    ContentBundle.joins(:root_content_source)
      .where(content_sources: { classified_at: nil })
      .where("content_sources.metadata->>'author_username' = ?", "garrytan")
      .order(published_at: :desc)
  end

  def classify_bundle_with_progress(bundle, index, total)
    source = bundle.root_content_source
    return if source.classified_at.present?

    text = build_classification_text(bundle)
    result = classify_source(source, text)

    pct = ((index + 1).to_f / total * 100).round(1)
    elapsed = Time.current - @start_time
    rate = (index + 1) / elapsed
    remaining = (total - index - 1) / rate
    eta = format_duration(remaining)

    channel_names = result[:channels].map(&:name).join(", ")
    method = result[:method]
    log "[#{timestamp}] [Classifier] [#{index + 1}/#{total}] (#{pct}%) ETA: #{eta} - #{method}: #{channel_names.truncate(50)}"
  rescue => e
    @stats[:errors] += 1
    log "[#{timestamp}] [Classifier] [#{index + 1}/#{total}] ERROR: #{e.message}"
  end

  def build_classification_text(bundle)
    source = bundle.root_content_source
    parts = [source.raw_content]

    # Include thread context if available
    if bundle.thread? || bundle.quote_thread?
      bundle.content_sources.each do |cs|
        next if cs == source
        parts << cs.raw_content if cs.raw_content.present?
      end
    end

    parts.compact.join("\n\n---\n\n").truncate(4000)
  end

  def classify_source(source, text)
    # Pass 1: Keyword matching
    channels = Channel.match_by_keywords(text)

    if channels.any?
      @stats[:keyword] += 1
      save_classifications(source, channels, "keyword")
      return { channels: channels, method: "keyword" }
    end

    # Pass 2: LLM fallback
    channels = classify_with_llm(text)

    if channels.any?
      @stats[:llm] += 1
      save_classifications(source, channels, "llm")
      return { channels: channels, method: "llm" }
    end

    # Fallback to uncategorized
    @stats[:uncategorized] += 1
    uncategorized = Channel.find_by(name: "uncategorized")
    save_classifications(source, [uncategorized].compact, "llm", "No matching channels found")
    { channels: [uncategorized].compact, method: "uncategorized" }
  end

  def classify_with_llm(text)
    adapter = AnthropicAdapter.new(model: MODEL_HAIKU)
    llm = LlmClient.new(adapter: adapter)

    prompt = <<~PROMPT
      Classify this tweet into the appropriate channels:

      "#{text}"

      Which channels does this belong to?
    PROMPT

    response = llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: SYSTEM_PROMPT
    )

    parse_llm_response(response[:content])
  rescue => e
    Rails.logger.error("[Classifier] LLM error: #{e.message}")
    []
  end

  def parse_llm_response(content)
    json_str = content.gsub(/```json\n?/, "").gsub(/```\n?/, "").strip
    parsed = JSON.parse(json_str)

    channel_names = Array(parsed["channels"])
    Channel.where(name: channel_names).to_a
  rescue JSON::ParserError => e
    Rails.logger.error("[Classifier] Failed to parse LLM response: #{content}")
    []
  end

  def save_classifications(source, channels, method, reasoning = nil)
    ContentClassification.classify_source(
      source,
      channels: channels,
      source: method,
      confidence: method == "keyword" ? 1.0 : 0.9,
      reasoning: reasoning
    )
    source.update!(classified_at: Time.current)
  end

  def log_final_stats(total)
    elapsed = Time.current - @start_time
    log ""
    log "[Classifier] Classification complete!"
    log "  Total: #{total}"
    log "  Keyword matches: #{@stats[:keyword]}"
    log "  LLM classified: #{@stats[:llm]}"
    log "  Uncategorized: #{@stats[:uncategorized]}"
    log "  Errors: #{@stats[:errors]}"
    log "  Time: #{format_duration(elapsed)}"
  end

  def setup_log_file
    log_dir = Rails.root.join("log", "channels")
    FileUtils.mkdir_p(log_dir)
    @log_file = File.open(log_dir.join("classifier.log"), "a")
  end

  def close_log_file
    @log_file&.close
  end

  def log(message)
    puts message if verbose
    $stdout.flush if verbose
    @log_file&.puts(message)
    @log_file&.flush
    Rails.logger.info(message)
  end

  def timestamp
    Time.current.strftime("%Y-%m-%d %H:%M:%S")
  end

  def format_duration(seconds)
    return "0s" if seconds <= 0
    mins = (seconds / 60).floor
    secs = (seconds % 60).round
    mins > 0 ? "#{mins}m #{secs}s" : "#{secs}s"
  end
end
