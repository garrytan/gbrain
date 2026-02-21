# Batch classifies unclassified XPosts into Channels (or "ignored").
# Replaces binary worthy/not-worthy with channel-based classification.
#
# 3-state output:
# - channel_id = real channel → political, ingest it
# - channel_id = "ignored" channel → not political, skip ingestion
# - channel_id = nil, classified_at set → unclear, still ingest (PostWorthinessEvaluator decides)
#
class XPostClassifierService
  include LlmResponseParser

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @channels = nil
    @ignored_channel = nil
  end

  # Classify all unclassified eligible XPosts
  def classify_pending
    pending = XPost.unclassified.oldest_first
    total = pending.count
    return { total: 0, worthy: 0, not_worthy: 0, unclear: 0 } if total == 0

    load_channels!

    batch_size = AppConstants.batch_processing[:classifier_batch_size]
    log "Classifying #{total} tweets in batches of #{batch_size}..."

    stats = { total: total, worthy: 0, not_worthy: 0, unclear: 0, batches: 0 }

    pending.find_in_batches(batch_size: batch_size) do |batch|
      stats[:batches] += 1
      results = classify_batch(batch)

      batch.each_with_index do |xpost, i|
        result = results[i] || { channel_name: "ignored", confidence: "low", reasoning: "Parse error" }

        channel = resolve_channel(result[:channel_name])

        xpost.update!(
          garrylist_worthy: channel_to_worthy(channel),
          channel_id: channel&.id,
          classification_confidence: result[:confidence],
          classification_category: result[:channel_name] || "unknown",
          classification_reasoning: result[:reasoning],
          classified_at: Time.current
        )

        case channel_to_worthy(channel)
        when true then stats[:worthy] += 1
        when false then stats[:not_worthy] += 1
        else stats[:unclear] += 1
        end
      end

      if @verbose
        done = stats[:worthy] + stats[:not_worthy] + stats[:unclear]
        pct = (done.to_f / total * 100).round(1)
        log "  [#{done}/#{total}] (#{pct}%) - #{stats[:worthy]} worthy, #{stats[:unclear]} unclear"
      end
    end

    log "Done: #{stats[:worthy]} worthy, #{stats[:unclear]} unclear, #{stats[:not_worthy]} not worthy"
    stats
  end

  private

  def load_channels!
    @ignored_channel = Channel.find_or_create_ignored!
    @channels = Channel.active.where.not(name: "ignored").pluck(:name, :display_name, :id).map do |name, display, id|
      { name: name, display_name: display, id: id }
    end
  end

  def channel_list_for_prompt
    @channels.map { |c| "- #{c[:name]}: #{c[:display_name]}" }.join("\n")
  end

  def system_prompt
    <<~PROMPT
      You are classifying tweets for Garry's List, a platform covering politics, policy, and ideas.

      BE PERMISSIVE. When in doubt, assign a channel rather than "ignored".

      For each tweet, classify it into ONE of these channels, or "ignored" if clearly non-political.

      IMPORTANT: You MUST use the EXACT channel names from this list. Do not invent or modify names.

      CHANNELS (use these exact names):
      #{channel_list_for_prompt}

      SPECIAL VALUES:
      - "ignored": Tweet is clearly not political/civic (pure tech, personal life, jokes, food, etc.)
      - null: Tweet is borderline/unclear - might be political but you're not sure

      NOTE: For California state politicians, use "state_politicians" (not "ca_politicians").

      For each tweet, return:
      1. channel: channel name from the list above, "ignored", or null
      2. confidence: "high" if very sure, "medium" if reasonably confident, "low" if uncertain
      3. reasoning: 1 sentence why

      ASSIGN A CHANNEL for:
      - Politics at any level (local, state, federal, international)
      - Policy discussions (taxes, housing, crime, regulation, trade, immigration)
      - Economic policy, capitalism, markets
      - Political philosophy, justice, liberty, American ideals
      - History, political history, biographies of political figures
      - Media criticism with political substance
      - Civic engagement, calls to action
      - Techno-optimism, technological progress, innovation, scientific breakthroughs
      - Abundance mindset, exponential improvement, civilizational progress
      - AI progress, energy abundance, space exploration, nuclear power

      MARK AS "ignored" ONLY for:
      - Personal updates (family, food, travel, workouts)
      - Pure jokes or memes without political substance
      - Product recommendations, business advice
      - Mundane startup/VC content (fundraising announcements, job posts, product launches with no broader angle)

      Use "ideas" channel for political philosophy, history, or content that doesn't fit other channels.

      Return JSON array in same order as input:
      [{"index": 1, "channel": "housing", "confidence": "high", "reasoning": "..."}, ...]
    PROMPT
  end

  def classify_batch(batch)
    tweets_text = batch.each_with_index.map do |xpost, i|
      "[#{i + 1}] @#{xpost.author_username}: #{xpost.text.truncate(280)}"
    end.join("\n\n")

    response = @llm.chat(
      system: system_prompt,
      messages: [{
        role: :user,
        content: "Classify these #{batch.size} tweets:\n\n#{tweets_text}\n\nReturn JSON: [{\"index\": 1, \"channel\": \"housing\", \"confidence\": \"high\", \"reasoning\": \"...\"}, ...]"
      }]
    )

    parse_results(response, batch.size)
  rescue => e
    Sentry.capture_exception(e, level: :warning, extra: { batch_size: batch.size })
    log "  ERROR: #{e.message}"
    Array.new(batch.size) { { channel_name: "ignored", confidence: "low", reasoning: e.message.truncate(100) } }
  end

  def parse_results(response, expected_count)
    text = strip_markdown_code_block(response[:content] || "")
    json_match = text.match(/\[[\s\S]*\]/)
    return Array.new(expected_count) { nil } unless json_match

    parsed = JSON.parse(json_match[0])
    results = Array.new(expected_count)

    parsed.each do |item|
      idx = (item["index"] || 0) - 1
      next if idx < 0 || idx >= expected_count

      results[idx] = {
        channel_name: item["channel"],  # string, "ignored", or nil
        confidence: item["confidence"]&.to_s || "medium",
        reasoning: item["reasoning"]&.to_s || ""
      }
    end

    results
  rescue JSON::ParserError
    Array.new(expected_count) { nil }
  end

  # Common LLM mistakes → correct channel name
  CHANNEL_ALIASES = {
    "ca_politicians" => "state_politicians",
    "california_politicians" => "state_politicians",
    "local_politicians" => "sf_politicians",
    "national_politicians" => "federal_politicians",
    "us_politicians" => "federal_politicians",
    "politics" => "ideas",
    "policy" => "ideas",
    "taxes" => "fiscal",
    "tax_policy" => "fiscal",
    "crime" => "public_safety",
    "safety" => "public_safety",
    "homeless" => "homelessness",
    "real_estate" => "housing",
    "zoning" => "housing",
    "tech" => "tech_regulation",
    "antitrust" => "tech_antitrust",
    "innovation" => "techno_optimism",
    "technology" => "techno_optimism",
    "tech_progress" => "techno_optimism",
    "progress" => "techno_optimism",
    "abundance" => "techno_optimism"
  }.freeze

  def resolve_channel(channel_name)
    return nil if channel_name.nil?                     # unclear
    return @ignored_channel if channel_name == "ignored" # not political

    # Normalize the channel name
    normalized = channel_name.to_s.downcase.strip

    # Check aliases first
    if CHANNEL_ALIASES[normalized]
      normalized = CHANNEL_ALIASES[normalized]
      Rails.logger.info "[XPostClassifier] Alias match: '#{channel_name}' → '#{normalized}'"
    end

    # Find the real channel by name (exact match)
    ch = @channels.find { |c| c[:name] == normalized }
    return Channel.find(ch[:id]) if ch

    # Fuzzy fallback: try partial match
    ch = @channels.find { |c| c[:name].include?(normalized) || normalized.include?(c[:name]) }
    if ch
      Rails.logger.warn "[XPostClassifier] Fuzzy channel match: '#{channel_name}' → '#{ch[:name]}'"
      return Channel.find(ch[:id])
    end

    # Unknown channel name from LLM → treat as unclear
    Rails.logger.warn "[XPostClassifier] Unknown channel name from LLM: '#{channel_name}' → treating as unclear"
    nil
  end

  # Map channel to the legacy worthy boolean for backward compatibility
  def channel_to_worthy(channel)
    return nil if channel.nil?          # unclear
    return false if channel.ignored?    # "ignored" = not worthy
    true                                 # real channel = worthy
  end

  def log(msg)
    puts msg if @verbose
    $stdout.flush if @verbose
  end
end
