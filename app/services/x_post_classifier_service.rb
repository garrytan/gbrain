# Batch classifies unclassified XPosts using centralized batch size
# This is the main optimization - 15x faster than 1 tweet/call
#
# 3-state classification (v0.10):
# - is_worthy: true = clearly political/civic content
# - is_worthy: false = clearly not political
# - is_worthy: null = unclear/borderline (still ingested, PostWorthinessEvaluator decides)
#
class XPostClassifierService
  SYSTEM_PROMPT = <<~PROMPT
    You are classifying tweets for Garry's List, a civic engagement platform focused on Bay Area and California politics.

    For each tweet, determine:
    1. is_worthy: true if clearly about politics/civic topics, false if clearly NOT political, null if borderline/unclear
    2. confidence: "high" if you're very sure, "medium" if reasonably confident, "low" if uncertain
    3. category: specific topic (e.g., "public safety", "elections", "housing", "government accountability", "taxes", "unclear")
    4. reasoning: 1 sentence why

    CLEARLY POLITICAL (is_worthy: true):
    - Local/state/federal government actions, elections, public safety, housing policy
    - Taxes, civic activism, political philosophy related to governance
    - Policy discussions, endorsements, political commentary

    CLEARLY NOT POLITICAL (is_worthy: false):
    - Pure tech/startups/VC content (unless intersects with policy)
    - Personal updates, jokes, business advice, product recommendations
    - Entertainment, sports, food, travel (unless policy angle)

    BORDERLINE/UNCLEAR (is_worthy: null):
    - Could be interpreted as political commentary but might just be general
    - Tech/business with possible policy implications
    - Social commentary that might or might not be civic
    - Ambiguous without more context

    Return JSON array in same order as input:
    [{"index": 1, "is_worthy": true/false/null, "confidence": "high/medium/low", "category": "...", "reasoning": "..."}, ...]
  PROMPT

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  # Classify all unclassified eligible XPosts
  def classify_pending
    pending = XPost.unclassified.oldest_first
    total = pending.count
    return { total: 0, worthy: 0, not_worthy: 0, unclear: 0 } if total == 0

    batch_size = AppConstants.batch_processing[:classifier_batch_size]
    log "Classifying #{total} tweets in batches of #{batch_size}..."

    stats = { total: total, worthy: 0, not_worthy: 0, unclear: 0, batches: 0 }

    pending.find_in_batches(batch_size: batch_size) do |batch|
      stats[:batches] += 1
      results = classify_batch(batch)

      batch.each_with_index do |xpost, i|
        result = results[i] || { is_worthy: false, confidence: "low", category: "error", reasoning: "Parse error" }

        xpost.update!(
          garrylist_worthy: result[:is_worthy],
          classification_confidence: result[:confidence],
          classification_category: result[:category],
          classification_reasoning: result[:reasoning],
          classified_at: Time.current
        )

        # Track 3-state results
        case result[:is_worthy]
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

  def classify_batch(batch)
    tweets_text = batch.each_with_index.map do |xpost, i|
      "[#{i + 1}] @#{xpost.author_username}: #{xpost.text.truncate(280)}"
    end.join("\n\n")

    response = @llm.chat(
      system: SYSTEM_PROMPT,
      messages: [{
        role: :user,
        content: "Classify these #{batch.size} tweets:\n\n#{tweets_text}\n\nReturn JSON: [{\"index\": 1, \"is_worthy\": true, \"category\": \"...\", \"reasoning\": \"...\"}, ...]"
      }]
    )

    parse_results(response, batch.size)
  rescue => e
    log "  ERROR: #{e.message}"
    Array.new(batch.size) { { is_worthy: false, category: "error", reasoning: e.message.truncate(100) } }
  end

  def parse_results(response, expected_count)
    text = response[:content] || ""
    json_match = text.match(/\[[\s\S]*\]/)
    return Array.new(expected_count) { nil } unless json_match

    parsed = JSON.parse(json_match[0])
    results = Array.new(expected_count)

    parsed.each do |item|
      idx = (item["index"] || 0) - 1
      next if idx < 0 || idx >= expected_count

      # 3-state: true, false, or nil (null in JSON)
      is_worthy = case item["is_worthy"]
      when true then true
      when false then false
      else nil  # null or any other value = unclear
      end

      results[idx] = {
        is_worthy: is_worthy,
        confidence: item["confidence"]&.to_s || "medium",
        category: item["category"]&.to_s || "unknown",
        reasoning: item["reasoning"]&.to_s || ""
      }
    end

    results
  rescue JSON::ParserError
    Array.new(expected_count) { nil }
  end

  def log(msg)
    puts msg if @verbose
    $stdout.flush if @verbose
  end
end
