# Batch classifies unclassified XPosts (15 per LLM call)
# This is the main optimization - 15x faster than 1 tweet/call
class XPostClassifierService
  BATCH_SIZE = 15

  SYSTEM_PROMPT = <<~PROMPT
    You are classifying tweets for Garry's List, a civic engagement platform focused on Bay Area and California politics.

    For each tweet, determine:
    1. is_worthy: true if about government, elections, public safety, housing policy, civic engagement, or political/civic topics relevant to California
    2. category: specific topic (e.g., "public safety", "elections", "housing", "government accountability", "taxes")
    3. reasoning: 1 sentence why

    INCLUDE: Local/state/federal government, elections, public safety, housing policy, taxes, civic activism, political philosophy related to governance
    EXCLUDE: Tech/startups/VC (unless political), personal updates, jokes, business advice, product recommendations

    Return JSON array in same order as input.
  PROMPT

  def initialize(verbose: false)
    @verbose = verbose
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.dig(:anthropic, :api_key))
  end

  # Classify all unclassified eligible XPosts
  def classify_pending
    pending = XPost.unclassified.oldest_first
    total = pending.count
    return { total: 0, worthy: 0, not_worthy: 0 } if total == 0

    log "Classifying #{total} tweets in batches of #{BATCH_SIZE}..."

    stats = { total: total, worthy: 0, not_worthy: 0, batches: 0 }

    pending.find_in_batches(batch_size: BATCH_SIZE) do |batch|
      stats[:batches] += 1
      results = classify_batch(batch)

      batch.each_with_index do |xpost, i|
        result = results[i] || { is_worthy: false, category: "error", reasoning: "Parse error" }

        xpost.update!(
          garrylist_worthy: result[:is_worthy],
          classification_category: result[:category],
          classification_reasoning: result[:reasoning],
          classified_at: Time.current
        )

        result[:is_worthy] ? stats[:worthy] += 1 : stats[:not_worthy] += 1
      end

      if @verbose
        pct = ((stats[:worthy] + stats[:not_worthy]).to_f / total * 100).round(1)
        log "  [#{stats[:worthy] + stats[:not_worthy]}/#{total}] (#{pct}%) - #{stats[:worthy]} worthy"
      end
    end

    log "Done: #{stats[:worthy]} worthy, #{stats[:not_worthy]} not worthy"
    stats
  end

  private

  def classify_batch(batch)
    tweets_text = batch.each_with_index.map do |xpost, i|
      "[#{i + 1}] @#{xpost.author_username}: #{xpost.text.truncate(280)}"
    end.join("\n\n")

    response = @client.messages.create(
      model: "claude-sonnet-4-20250514",
      max_tokens: 2000,
      system: SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content: "Classify these #{batch.size} tweets:\n\n#{tweets_text}\n\nReturn JSON: [{\"index\": 1, \"is_worthy\": true, \"category\": \"...\", \"reasoning\": \"...\"}, ...]"
      }]
    )

    parse_results(response, batch.size)
  rescue => e
    log "  ERROR: #{e.message}"
    Array.new(batch.size) { { is_worthy: false, category: "error", reasoning: e.message.truncate(100) } }
  end

  def parse_results(response, expected_count)
    text = response.content.first&.text || ""
    json_match = text.match(/\[[\s\S]*\]/)
    return Array.new(expected_count) { nil } unless json_match

    parsed = JSON.parse(json_match[0])
    results = Array.new(expected_count)

    parsed.each do |item|
      idx = (item["index"] || 0) - 1
      next if idx < 0 || idx >= expected_count
      results[idx] = {
        is_worthy: item["is_worthy"] == true,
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
