# Opus-powered fact-check pipeline that produces proposals for human review.
#
# Pipeline:
#
#   Call 1: Opus extracts ALL claims ──────────────── ~15s
#        │  (extraction prompt includes embedded tweet text if available)
#        ▼
#   Pre-blast tweet fetch ─────────────────────────── ~1-2s
#   ├─ Scan body for {{tweet:URL}} patterns
#   ├─ Batch-fetch tweet content via XApiService
#   └─ Non-fatal: rescue → empty map
#        │
#        ▼
#   Parallel blast (configurable wall timeout, Concurrent::Promises):
#   ├─ Embedded tweet injection (URL-matched, score: 1.0)
#   ├─ Exa search per claim (include_content: true)
#   ├─ Captain search per claim (internal KB)
#   ├─ Grok x_search (attribution + x.com-linked claims)
#   ├─ LinkValidator HEAD checks (existing links)
#   └─ tool_log captures every call + result (metadata only)
#        │
#        ▼
#   Call 1.5: ONE batch Haiku call ────────────────── ~2-3s
#   (extract supporting/contradicting sentences per claim)
#        │
#        ▼
#   Call 2: Opus judges condensed evidence ──────────── ~15-20s
#   (confidence scores 0.0-1.0 per item, claim_id echo)
#        │
#        ▼
#   Post-judgment filters ─────────────────────────── instant
#   ├─ Drop advisory items where claim has working link
#   └─ Drop advisory items with confidence < threshold
#        │
#        ▼
#   Result stored in structured_content["fact_check"]
#   with full tool_log for debugging
#
# Two modes:
#   :editor → items include current_text + proposed_text (for admin review pane)
#   :critic → items include analysis, counter-arguments, tweet suggestions (for chat)
#
# Global semaphore limits concurrent instances (config[:concurrency_limit]).
# Service raises on errors; callers (FactCheckJob, pipeline, chat tools) rescue.
#
# Usage:
#   result = FactCheckService.new(body:, mode: :editor, existing_urls: [], post: nil).check
#   result # => { "items" => [...], "summary" => {...}, "ran_at" => ..., "duration_seconds" => ..., "tool_log" => {...} }
#
class FactCheckService
  include VerboseLogging
  self.verbose_logging = true

  SEMAPHORE = Concurrent::Semaphore.new(
    (AppConstants.fact_check&.dig(:concurrency_limit) || 3).to_i
  )

  def initialize(body:, mode: :editor, existing_urls: [], post: nil)
    @body = body
    @mode = mode.to_sym
    @existing_urls = Set.new(existing_urls)
    @post = post
    @opus = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @haiku = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @embedded_tweet_texts = {}
    # tool_log stores metadata only (counts, timing, queries) — NOT full response content.
    @tool_log = {
      "started_at" => nil, "services" => {}, "claims_extracted" => 0,
      "evidence_blast" => [], "llm_calls" => [], "filters_applied" => {}
    }
  end

  def check
    started_at = Time.current

    timeout = (config[:concurrency_timeout] || 30).to_i
    acquired = SEMAPHORE.try_acquire(1, timeout)
    raise "FactCheckService semaphore timeout (#{timeout}s)" unless acquired

    begin
      result = run_pipeline
    ensure
      SEMAPHORE.release
    end

    duration = (Time.current - started_at).round(1)
    result.merge(
      "ran_at" => started_at.iso8601,
      "duration_seconds" => duration,
      "tool_log" => @tool_log
    )
  end

  private

  def run_pipeline
    # Log service availability for debugging
    @tool_log["started_at"] = Time.current.iso8601
    @tool_log["services"] = {
      "exa" => { "available" => WebSearchService.available? },
      "captain" => { "available" => CaptainService.available? },
      "grok" => { "available" => Rails.application.credentials.dig(:xai, :api_key).present? },
      "x_api" => { "available" => Rails.application.credentials.dig(:x, :bearer_token).present? }
    }
    log "[FactCheckService] Service availability: #{@tool_log["services"].map { |k, v| "#{k}=#{v["available"]}" }.join(", ")}"

    # Gate checks
    word_count = @body.split(/\s+/).size
    if word_count < (config[:min_body_words] || 100)
      log "[FactCheckService] Body too short (#{word_count} words)"
      return empty_result("body_too_short")
    end

    # Pre-blast: fetch embedded tweet content (non-fatal)
    @embedded_tweet_texts = fetch_embedded_tweets
    log "[FactCheckService] Embedded tweets: #{@embedded_tweet_texts.size} fetched" if @embedded_tweet_texts.any?

    # Call 1: Opus extracts ALL claims
    log "[FactCheckService] Call 1: Extracting claims with Opus..."
    claims = extract_claims
    log "[FactCheckService] Found #{claims.size} claims"

    return empty_result("no_claims") if claims.empty?

    # Parallel blast: search for evidence
    log "[FactCheckService] Parallel blast: searching #{[claims.size, max_claims_per_blast].min} claims..."
    evidence = parallel_evidence_blast(claims, embedded_tweets: @embedded_tweet_texts)
    log "[FactCheckService] Evidence gathered for #{evidence.count { |_, v| v[:sources].present? }} claims"

    # Call 1.5: Haiku condenses evidence
    log "[FactCheckService] Call 1.5: Haiku condensing evidence..."
    condensed = condense_evidence(claims, evidence)
    log "[FactCheckService] Condensed #{condensed.size} claim evidence bundles"

    # Call 2: Opus judges
    log "[FactCheckService] Call 2: Opus judging #{condensed.size} claims..."
    items = judge_claims(claims, condensed)
    log "[FactCheckService] Produced #{items.size} items"

    # Post-judgment filters: suppress low-quality advisory items
    items = apply_post_judgment_filters(items, claims)

    build_result(items)
  end

  # ─────────────────────────────────────────────────────────────
  # CALL 1: Opus extracts claims
  # ─────────────────────────────────────────────────────────────

  def extract_claims
    messages = [{ role: :user, content: extraction_prompt }]
    tools = [extraction_tool]

    if defined?(EvalLogger)
      EvalLogger.llm_start("FactCheckService", phase: "extraction")
      EvalLogger.llm_input(system: nil, messages: messages, tools: tools)
    end

    llm_start = Time.current
    response = @opus.chat(
      messages: messages,
      tools: tools,
      tool_choice: { type: "tool", name: "report_claims" }
    )
    extraction_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: extraction_duration_ms)
      EvalLogger.llm_complete("FactCheckService (extraction)", duration_s: Time.current - llm_start)
    end

    @tool_log["llm_calls"] << {
      "phase" => "extraction", "model" => "opus", "started_at" => llm_start.iso8601,
      "duration_ms" => extraction_duration_ms,
      "input_tokens" => response[:usage]&.dig(:input_tokens),
      "output_tokens" => response[:usage]&.dig(:output_tokens)
    }

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    (input[:claims] || []).map.with_index(1) do |claim, i|
      {
        id: "claim_#{i}",
        text: claim["text"].to_s,
        category: claim["category"].to_s,
        context_sentence: claim["context_sentence"].to_s,
        has_existing_link: claim["has_existing_link"] == true,
        existing_link_url: claim["existing_link_url"].to_s
      }
    end.reject { |c| c[:text].blank? }
  end

  # ─────────────────────────────────────────────────────────────
  # PRE-BLAST: Fetch embedded tweet content
  # ─────────────────────────────────────────────────────────────

  def fetch_embedded_tweets
    tweet_urls = @body.scan(UrlExtractor::TWEET_EMBED_PATTERN) # [[url, id], ...]
    return {} if tweet_urls.empty?

    log "[FactCheckService] Found #{tweet_urls.size} embedded tweets in body"

    x_api = XApiService.new # Raises if no bearer token — caught by rescue below
    tweet_ids = tweet_urls.map { |_, id| id }.uniq
    tweets = x_api.fetch_tweets(tweet_ids)

    # Build URL → {text:, author:} map
    tweet_map = {}
    tweets.each do |tweet|
      tweet_map[tweet["id"]] = {
        text: x_api.full_text(tweet),
        author: tweet.dig("author", "username") || tweet["author_id"]
      }
    end

    result = {}
    tweet_urls.each { |url, id| result[url] = tweet_map[id] if tweet_map[id] }

    @tool_log["embedded_tweets"] = { "found" => tweet_urls.size, "fetched" => tweets.size }
    result
  rescue => e
    log "[FactCheckService] Tweet fetch failed (non-fatal): #{e.class}: #{e.message}"
    @tool_log["embedded_tweets"] = { "error" => e.message }
    {}
  end

  # ─────────────────────────────────────────────────────────────
  # PARALLEL BLAST: Search for evidence
  # ─────────────────────────────────────────────────────────────

  def parallel_evidence_blast(claims, embedded_tweets: {})
    blast_timeout = (config[:blast_timeout] || 15).to_i
    blocked = config[:blocked_domains] || []
    min_score = config[:min_relevance_score] || 0.3

    # Cap claims for blast, prioritize by type
    capped = claims.first(max_claims_per_blast)

    # Shared Grok instance — no Mutex (race on @search_count costs $0.005 max)
    grok = begin
      GrokSearchService.new if Rails.application.credentials.dig(:xai, :api_key).present?
    rescue => e
      log "[FactCheckService] Grok init failed: #{e.message}"
      nil
    end

    # Thread-safe array for per-claim logs
    claim_logs = Concurrent::Array.new

    futures = capped.map do |claim|
      Concurrent::Promises.future do
        sources = []
        embedded_tweet_count = 0
        exa_searched = false
        exa_count = 0
        captain_searched = false
        captain_count = 0
        grok_searched = false
        grok_count = 0

        # Embedded tweet injection: URL-only matching (primary source, score: 1.0)
        embedded_tweets.each do |tweet_url, tweet_data|
          if claim[:existing_link_url]&.include?(tweet_url)
            sources << { title: "@#{tweet_data[:author]}", url: tweet_url,
                         content: tweet_data[:text], score: 1.0, source: "embedded_tweet" }
            embedded_tweet_count += 1
          end
        end

        # Exa search
        if WebSearchService.available?
          exa_searched = true
          begin
            exa_result = WebSearchService.search(
              claim[:text], num_results: 3, include_content: true, category: "news"
            )
            exa_sources = (exa_result[:results] || [])
              .reject { |r| blocked.any? { |d| r[:url]&.include?(d) } }
              .reject { |r| @existing_urls.include?(r[:url]) }
              .select { |r| r[:score].to_f >= min_score }
              .map { |r| { title: r[:title], url: r[:url], content: r[:content], score: r[:score], source: "exa" } }
            exa_count = exa_sources.size
            sources.concat(exa_sources)
          rescue => e
            log "[FactCheckService] Exa search failed for '#{claim[:text].truncate(50)}': #{e.message}"
          end
        end

        # Captain search
        if CaptainService.available?
          captain_searched = true
          begin
            captain_result = CaptainService.search_all(claim[:text], limit_per_dataset: 2)
            captain_sources = (captain_result[:results] || []).map do |r|
              { title: r[:title], url: r[:url], content: r[:snippet], score: 0.0, source: "captain" }
            end
            captain_count = captain_sources.size
            sources.concat(captain_sources)
          rescue => e
            log "[FactCheckService] Captain search failed for '#{claim[:text].truncate(50)}': #{e.message}"
          end
        end

        # Grok x_search: attribution claims + claims linking to x.com/twitter.com
        # Note: Grok's 30s http timeout > 15s blast_timeout — future.value(blast_timeout) caps it.
        if grok && (claim[:category] == "attribution" || claim[:existing_link_url]&.match?(/x\.com|twitter\.com/))
          grok_searched = true
          begin
            grok_results = grok.x_search(query: claim[:text])
            grok_sources = grok_results.map { |r|
              { title: "@#{r[:author]}", url: r[:url], content: r[:text], score: 0.0, source: "grok" }
            }
            grok_count = grok_sources.size
            sources.concat(grok_sources)
          rescue => e
            log "[FactCheckService] Grok search failed for '#{claim[:text].truncate(50)}': #{e.message}"
          end
        end

        # Link validation for claims with existing links
        link_status = nil
        if claim[:has_existing_link] && claim[:existing_link_url].present?
          begin
            validation = LinkValidatorService.validate([claim[:existing_link_url]])
            link_status = validation[claim[:existing_link_url]]
          rescue => e
            log "[FactCheckService] Link validation failed: #{e.message}"
          end
        end

        claim_logs << {
          "claim_id" => claim[:id], "claim_text" => claim[:text].truncate(100),
          "embedded_tweet" => { "matched" => embedded_tweet_count },
          "exa" => { "searched" => exa_searched, "results" => exa_count },
          "captain" => { "searched" => captain_searched, "results" => captain_count },
          "grok" => { "searched" => grok_searched, "results" => grok_count },
          "link_validation" => link_status.present? ? "checked" : "skipped",
          "total_sources" => sources.size
        }

        [claim[:id], { sources: sources, link_status: link_status }]
      end
    end

    # Collect with wall timeout
    results = {}
    futures.each do |future|
      begin
        key, value = future.value(blast_timeout)
        results[key] = value || { sources: [], link_status: nil }
      rescue => e
        log "[FactCheckService] Future collection error: #{e.message}"
      end
    end

    @tool_log["evidence_blast"] = claim_logs.to_a

    # Claims that weren't in the blast get empty evidence
    claims.each { |c| results[c[:id]] ||= { sources: [], link_status: nil } }
    results
  end

  # ─────────────────────────────────────────────────────────────
  # CALL 1.5: Haiku condenses evidence
  # ─────────────────────────────────────────────────────────────

  def condense_evidence(claims, evidence)
    # Build condensation prompt with all claims and their evidence
    claim_blocks = claims.map do |claim|
      ev = evidence[claim[:id]] || { sources: [], link_status: nil }
      sources_text = ev[:sources].map.with_index(1) do |s, i|
        "  Source #{i} (#{s[:source]}): #{s[:title]}\n  URL: #{s[:url]}\n  Content: #{s[:content].to_s.truncate(500)}"
      end.join("\n\n")

      link_text = if ev[:link_status]
        "  Existing link: #{claim[:existing_link_url]} — #{ev[:link_status][:reachable] ? 'reachable' : 'broken'} (#{ev[:link_status][:status]})"
      else
        ""
      end

      "Claim [#{claim[:id]}]: #{claim[:text]}\nContext: #{claim[:context_sentence]}\n#{link_text}\n#{sources_text.presence || '  No sources found.'}"
    end.join("\n\n---\n\n")

    return {} if claim_blocks.blank?

    condense_messages = [{ role: :user, content: condensation_prompt(claim_blocks) }]
    condense_tools = [condensation_tool]

    if defined?(EvalLogger)
      EvalLogger.llm_start("FactCheckService", phase: "condensation")
      EvalLogger.llm_input(system: nil, messages: condense_messages, tools: condense_tools)
    end

    llm_start = Time.current
    response = @haiku.chat(
      messages: condense_messages,
      tools: condense_tools,
      tool_choice: { type: "tool", name: "condense_evidence" }
    )
    condensation_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: condensation_duration_ms)
      EvalLogger.llm_complete("FactCheckService (condensation)", duration_s: Time.current - llm_start)
    end

    @tool_log["llm_calls"] << {
      "phase" => "condensation", "model" => "haiku", "started_at" => llm_start.iso8601,
      "duration_ms" => condensation_duration_ms,
      "input_tokens" => response[:usage]&.dig(:input_tokens),
      "output_tokens" => response[:usage]&.dig(:output_tokens)
    }

    tool_use = response.dig(:tool_use)&.first
    return {} unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    result = {}
    (input[:condensed] || []).each do |item|
      result[item["claim_id"].to_s] = {
        supporting: item["supporting"].to_s,
        contradicting: item["contradicting"].to_s,
        best_source_url: item["best_source_url"].to_s,
        best_source_title: item["best_source_title"].to_s
      }
    end
    result
  rescue => e
    log "[FactCheckService] Condensation failed (non-fatal): #{e.message}"
    {}
  end

  # ─────────────────────────────────────────────────────────────
  # CALL 2: Opus judges claims
  # ─────────────────────────────────────────────────────────────

  def judge_claims(claims, condensed)
    judge_messages = [{ role: :user, content: judgment_prompt(claims, condensed) }]
    judge_tools = [judgment_tool]

    if defined?(EvalLogger)
      EvalLogger.llm_start("FactCheckService", phase: "judgment")
      EvalLogger.llm_input(system: nil, messages: judge_messages, tools: judge_tools)
    end

    llm_start = Time.current
    response = @opus.chat(
      messages: judge_messages,
      tools: judge_tools,
      tool_choice: { type: "tool", name: "report_fact_check" }
    )
    judgment_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: judgment_duration_ms)
      EvalLogger.llm_complete("FactCheckService (judgment)", duration_s: Time.current - llm_start)
    end

    @tool_log["llm_calls"] << {
      "phase" => "judgment", "model" => "opus", "started_at" => llm_start.iso8601,
      "duration_ms" => judgment_duration_ms,
      "input_tokens" => response[:usage]&.dig(:input_tokens),
      "output_tokens" => response[:usage]&.dig(:output_tokens)
    }

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    (input[:items] || []).map.with_index(1) do |item, i|
      {
        "id" => "fc_#{i}",
        "claim_id" => item["claim_id"].to_s,
        "confidence" => item["confidence"].to_f,
        "type" => item["type"].to_s,
        "severity" => item["severity"].to_s,
        "category" => item["category"].to_s,
        "commentary" => item["commentary"].to_s,
        "current_text" => item["current_text"].presence,
        "proposed_text" => item["proposed_text"].presence,
        "source_url" => item["source_url"].presence,
        "source_title" => item["source_title"].presence,
        "context_sentence" => item["context_sentence"].to_s
      }
    end
  end

  # ─────────────────────────────────────────────────────────────
  # POST-JUDGMENT FILTERS
  # ─────────────────────────────────────────────────────────────

  def apply_post_judgment_filters(items, claims)
    original_count = items.size

    # Build claim lookup by ID for O(1) access
    claims_by_id = claims.index_by { |c| c[:id] }

    # Filter 1: Suppress advisory items where claim has working existing link
    items = items.reject do |item|
      next false unless item["type"] == "advisory" && item["severity"] == "yellow"
      claim = claims_by_id[item["claim_id"]]
      next false unless claim&.dig(:has_existing_link)
      log "[FactCheckService] Filtered: advisory '#{item["commentary"].to_s.truncate(60)}' — has existing link"
      true
    end

    # Filter 2: Drop advisory items with confidence below threshold
    min_conf = (config[:min_advisory_confidence] || 0.6).to_f
    items = items.reject do |item|
      next false unless item["type"] == "advisory"
      next false if item["confidence"].to_f >= min_conf
      log "[FactCheckService] Filtered: advisory '#{item["commentary"].to_s.truncate(60)}' — confidence #{item["confidence"]} < #{min_conf}"
      true
    end

    filtered_count = original_count - items.size
    log "[FactCheckService] Post-judgment filters: #{filtered_count} items filtered (#{original_count} → #{items.size})" if filtered_count > 0

    @tool_log["filters_applied"] = {
      "original_count" => original_count,
      "filtered_count" => filtered_count,
      "min_advisory_confidence" => min_conf
    }

    items
  end

  # ─────────────────────────────────────────────────────────────
  # RESULT BUILDING
  # ─────────────────────────────────────────────────────────────

  def build_result(items)
    summary = {
      "total" => items.size,
      "verified" => items.count { |i| i["type"] == "verified" },
      "actionable" => items.count { |i| i["type"] == "actionable" },
      "advisory" => items.count { |i| i["type"] == "advisory" },
      "red" => items.count { |i| i["severity"] == "red" },
      "yellow" => items.count { |i| i["severity"] == "yellow" },
      "green" => items.count { |i| i["severity"] == "green" }
    }

    { "items" => items, "summary" => summary }
  end

  def empty_result(reason)
    {
      "items" => [],
      "summary" => { "total" => 0, "verified" => 0, "actionable" => 0, "advisory" => 0, "red" => 0, "yellow" => 0, "green" => 0 },
      "skipped" => reason
    }
  end

  # ─────────────────────────────────────────────────────────────
  # PROMPTS
  # ─────────────────────────────────────────────────────────────

  def extraction_prompt
    tweet_context = ""
    if @embedded_tweet_texts.present?
      tweet_context = "\nEMBEDDED TWEETS IN THIS POST (these are primary sources — claims backed by these tweets should have has_existing_link: true with the tweet URL):\n" +
        @embedded_tweet_texts.map { |url, d| "- #{url}: \"#{d[:text].to_s.truncate(200)}\" — @#{d[:author]}" }.join("\n") + "\n"
    end

    <<~PROMPT
      You are a fact-checker for a civic journalism platform. Extract ALL specific factual claims from this blog post.

      A claim is any statement that can be verified or falsified:
      - Numbers, statistics, percentages (e.g., "12-1 vote", "$2.3 million", "47%")
      - Dates or timelines (e.g., "passed in January 2026", "three years ago")
      - Named votes, resolutions, or policy actions (e.g., "SB 1234", "Proposition K")
      - Attributed statements (e.g., "According to the Chronicle", "the Mayor said")
      - Named entities with specific roles or actions
      - Cause-effect claims ("X led to Y")

      For each claim, note:
      - The specific verifiable text
      - What category it falls into
      - The full sentence for context
      - Whether the claim already has a markdown link in the text
      - If it has a link, what URL
      #{tweet_context}
      General opinions ("this policy is bad") do NOT count as claims.

      POST BODY:
      #{@body}
    PROMPT
  end

  def condensation_prompt(claim_blocks)
    <<~PROMPT
      For each claim below, extract the most relevant supporting and contradicting evidence from the provided sources.
      Be specific — quote exact numbers, dates, or statements from the sources.
      If no relevant evidence exists, say "No evidence found."
      Pick the single best source URL for each claim.

      #{claim_blocks}
    PROMPT
  end

  def judgment_prompt(claims, condensed)
    mode_instruction = if @mode == :critic
      <<~MODE
        You are in CRITIC mode. For each claim, provide:
        - Detailed analysis with counter-arguments
        - Suggestions for stronger sourcing
        - Potential tweet-worthy angles
        Do NOT provide current_text/proposed_text replacements.
      MODE
    else
      <<~MODE
        You are in EDITOR mode. For actionable items (factual errors, misattributions, etc.),
        provide current_text (exact substring from the post) and proposed_text (corrected version).
        For advisory items (unsourced but likely accurate), provide commentary only.
        For verified items, confirm with source.
      MODE
    end

    claims_with_evidence = claims.map do |claim|
      ev = condensed[claim[:id]] || {}
      <<~CLAIM
        Claim [#{claim[:id]}]: #{claim[:text]}
        Context: #{claim[:context_sentence]}
        Category: #{claim[:category]}
        Has link: #{claim[:has_existing_link]}
        Supporting evidence: #{ev[:supporting].presence || 'None'}
        Contradicting evidence: #{ev[:contradicting].presence || 'None'}
        Best source: #{ev[:best_source_title]} (#{ev[:best_source_url]})
      CLAIM
    end.join("\n---\n")

    <<~PROMPT
      You are a fact-checker for a civic journalism platform (Garry's List).
      Judge each claim based on the evidence gathered.

      #{mode_instruction}

      IMPORTANT: For each item, include the claim_id (e.g., "claim_1") and a confidence score (0.0-1.0).

      Severity levels:
      - red: Factual error, libel risk, or broken critical link — must fix before publishing
      - yellow: Unsourced claim, weak attribution, or minor inaccuracy — should review
      - green: Verified claim with evidence — no action needed

      Item types:
      - actionable: Has a concrete correction (current_text → proposed_text)
      - advisory: Commentary only, no text replacement (e.g., "consider adding a source")
      - verified: Confirmed accurate by evidence

      Categories: factual_error, libel_risk, broken_link, misattribution, unsourced, person_org_error

      CALIBRATION RULES (follow these strictly):
      1. Embedded tweets ({{tweet:URL}}) ARE primary sources. If a claim cites an embedded tweet, it IS sourced — mark as verified/green unless the claim misquotes the tweet.
      2. Claims with working markdown links are SOURCED. Default to verified/green unless evidence contradicts the linked source.
      3. Widely-known, easily-verifiable facts (e.g., "Apple makes the iPhone", "San Francisco is in California") → verified/green even without evidence.
      4. The bar for advisory/yellow is HIGH. "Could not find a source" is NOT sufficient reason for advisory. Only flag as advisory when there is genuine reason to doubt accuracy or when the claim is specific enough that sourcing would materially improve the article.
      5. Prefer fewer, higher-quality items over many low-confidence flags. Quality > quantity.

      Confidence scoring rubric:
      - 1.0: Certain — direct evidence confirms or contradicts
      - 0.8-0.9: High confidence — strong indirect evidence
      - 0.6-0.7: Moderate — some evidence but incomplete
      - 0.3-0.5: Low — educated guess, limited evidence
      - 0.0-0.2: Very low — speculative

      CLAIMS:
      #{claims_with_evidence}

      POST BODY (for finding exact substrings):
      #{@body}
    PROMPT
  end

  # ─────────────────────────────────────────────────────────────
  # TOOL DEFINITIONS
  # ─────────────────────────────────────────────────────────────

  def extraction_tool
    {
      name: "report_claims",
      description: "Report all factual claims found in the post body",
      input_schema: {
        type: "object",
        properties: {
          claims: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "The specific verifiable claim" },
                category: { type: "string", enum: %w[statistic date_timeline policy_action attribution entity cause_effect], description: "Claim category" },
                context_sentence: { type: "string", description: "Full sentence containing the claim" },
                has_existing_link: { type: "boolean", description: "Whether this claim already has a markdown link" },
                existing_link_url: { type: "string", description: "URL of existing link, if any" }
              },
              required: %w[text category context_sentence has_existing_link]
            }
          }
        },
        required: ["claims"]
      }
    }
  end

  def condensation_tool
    {
      name: "condense_evidence",
      description: "Condense search evidence into supporting/contradicting summaries per claim",
      input_schema: {
        type: "object",
        properties: {
          condensed: {
            type: "array",
            items: {
              type: "object",
              properties: {
                claim_id: { type: "string", description: "The claim ID (e.g., claim_1)" },
                supporting: { type: "string", description: "Key supporting evidence (quotes, numbers)" },
                contradicting: { type: "string", description: "Key contradicting evidence, if any" },
                best_source_url: { type: "string", description: "URL of the best matching source" },
                best_source_title: { type: "string", description: "Title of the best matching source" }
              },
              required: %w[claim_id supporting contradicting]
            }
          }
        },
        required: ["condensed"]
      }
    }
  end

  def judgment_tool
    severity_desc = "red = must fix, yellow = should review, green = verified"
    type_desc = "actionable = has correction, advisory = commentary only, verified = confirmed"

    {
      name: "report_fact_check",
      description: "Report fact-check findings for each claim",
      input_schema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                claim_id: { type: "string", description: "The claim ID this item is for (e.g., claim_1)" },
                confidence: { type: "number", description: "Confidence in this assessment (0.0-1.0)" },
                type: { type: "string", enum: %w[actionable advisory verified], description: type_desc },
                severity: { type: "string", enum: %w[red yellow green], description: severity_desc },
                category: { type: "string", enum: %w[factual_error libel_risk broken_link misattribution unsourced person_org_error] },
                commentary: { type: "string", description: "Explanation of the finding" },
                current_text: { type: "string", description: "Exact substring from the post (for actionable items)" },
                proposed_text: { type: "string", description: "Corrected text (for actionable items)" },
                source_url: { type: "string", description: "URL of the verifying source" },
                source_title: { type: "string", description: "Title of the verifying source" },
                context_sentence: { type: "string", description: "Full sentence for context" }
              },
              required: %w[claim_id confidence type severity category commentary context_sentence]
            }
          }
        },
        required: ["items"]
      }
    }
  end

  # ─────────────────────────────────────────────────────────────
  # CONFIG
  # ─────────────────────────────────────────────────────────────

  def config
    @config ||= AppConstants.fact_check || {}
  end

  def max_claims_per_blast
    (config[:max_claims_per_blast] || 15).to_i
  end
end
