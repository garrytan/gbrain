# Opus-powered fact-check pipeline that produces proposals for human review.
#
# Pipeline:
#
#   Call 1: Opus extracts ALL claims + risk_tier ──── ~15s
#        │  (extraction prompt includes embedded tweet text if available)
#        │  Retry once if 0 claims returned (reinforced prompt)
#        │  Each claim tagged: high/medium/low risk
#        ▼
#   Triage gate ─────────────────────────────────── instant
#   ├─ Keep high + medium risk claims (cap at max_claims_per_blast)
#   ├─ Auto-verify low risk claims (skip blast/condense/judge)
#   └─ Prevents 28-claim posts from taking 15+ minutes
#        │
#        ▼
#   Pre-blast tweet fetch ─────────────────────────── ~1-2s
#   ├─ Scan body for {{tweet:URL}} patterns
#   ├─ Batch-fetch tweet content via XApiService
#   └─ Non-fatal: rescue → empty map
#        │
#        ▼
#   Parallel blast (configurable wall timeout, Concurrent::Promises, priority-sorted):
#   ├─ Embedded tweet injection (URL-matched, score: 1.0)
#   ├─ Exa search per claim (diag: raw/blocked/dedup/final logged)
#   ├─ Captain search per claim (internal KB)
#   ├─ Grok x_search (attribution + x.com-linked claims)
#   ├─ Perplexity sonar (grounded fact verification with citations, all claims)
#   ├─ Bundle cross-reference (local, no API — searches primary + associated bundles)
#   ├─ Link validation:
#   │    x.com/twitter.com → XPost.find_by (DB) → XPost.retrieve (API) → fail
#   │    other URLs → LinkValidatorService HEAD check
#   └─ tool_log["evidence_blast"] captures every call + result per claim
#        │
#        ▼
#   Call 1.5: ONE batch Haiku call ────────────────── ~2-3s
#   ├─ Extract supporting/contradicting sentences per claim
#   ├─ Returns best_source_url/best_source_title per claim
#   ├─ Truncation detection: if stop_reason=max_tokens → log WARNING
#   └─ Fallback: if condensed empty but blast had evidence →
#        build_fallback_condensed (Perplexity preferred → highest-score)
#        │
#        ▼
#   Evidence attachment ─────────────────────────── instant
#   ├─ Backfill source_url/source_title on items where judge left empty
#   └─ Try condensed first, fall back to raw blast Perplexity
#        │
#        ▼
#   Call 2: Opus judges condensed evidence ──────────── ~15-20s
#   (confidence scores 0.0-1.0 per item, claim_id echo)
#   If judge returns 0 items → tool_log["judgment_empty"] + judgment_debug
#        │
#        ▼
#   Post-judgment filters ─────────────────────────── instant
#   ├─ Drop advisory items where claim has working link
#   ├─ Drop advisory items with confidence < threshold
#   ├─ Normalize uncited items to advisory/yellow (unless verified)
#   ├─ Promote advisory/uncited|unsourced → verified/green when evidence has best_source_url
#   ├─ Auto-flag unsourced claims matching SPECIFICS_PATTERN
#   ├─ Dedup: context, patch, paragraph consolidation
#   └─ Cap to max_items_final (priority: red > yellow > green)
#        │
#        ▼
#   Position annotation ─────────────────────────── instant
#   ├─ Match current_text or context_sentence against @body
#   ├─ Compute line/col/offset for diff view rendering
#   └─ Items without a body match get no position (shown as "Unlocated")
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
# Debugging:
#
#   1. tool_log (in DB) — stored in post.structured_content["fact_check"]["tool_log"]
#      Visible on /admin/posts/:id/fact_check under "Debug: Tool Log" collapsible.
#      Contains: service availability, claims list, per-claim evidence blast results
#      (Exa diag: raw/blocked/dedup/final), condensed evidence with best_source_url,
#      LLM call timing/tokens, judgment_empty flag + judge debug, filter stats.
#      Query: bin/rails runner "puts JSON.pretty_generate(Post.find(ID).structured_content.dig('fact_check','tool_log'))"
#
#   2. Sentry — FactCheckJob sends Sentry context (post_id, claims_extracted, items_count)
#      and a :warning when judgment_empty is true (includes judgment_debug with response
#      type and text preview). Search Sentry for "FactCheckJob: judge returned 0 items".
#
#   3. File log (dev only) — log/fact_check/post_{id}.log (VerboseLogging, overwritten each run)
#      Every log() call with timestamps. On admin fact_check page under "Debug: Full Log".
#      Ephemeral on Fly.io — use tool_log (DB) or Sentry for prod debugging.
#
#   4. Evals — EVAL_VERBOSE=1 bin/test-lane --eval test/evals/fact_check_eval_runner.rb
#      Writes full LLM I/O to log/evals/YYYYMMDD-{case}-{hex}.txt
#
#   5. Rails runner one-liners:
#      # Full tool_log:
#      bin/rails runner "puts JSON.pretty_generate(Post.find(ID).structured_content.dig('fact_check','tool_log'))"
#      # Evidence blast summary:
#      bin/rails runner "Post.find(ID).structured_content.dig('fact_check','tool_log','evidence_blast').each{|c| puts \"#{c['claim_id']}: exa=#{c.dig('exa','results')} captain=#{c.dig('captain','results')} total=#{c['total_sources']}\"}"
#      # Condensed evidence (best sources found):
#      bin/rails runner "Post.find(ID).structured_content.dig('fact_check','tool_log','condensed_evidence')&.each{|k,v| puts \"#{k}: #{v['best_source_url']}\"}"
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

  def initialize(body:, mode: :editor, existing_urls: [], post: nil, on_progress: nil)
    @body = body
    @mode = mode.to_sym
    @existing_urls = Set.new(existing_urls)
    @post = post
    @on_progress = on_progress
    @opus = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @haiku = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @x_api = begin
      XApiService.new if Rails.application.credentials.dig(:x, :bearer_token).present?
    rescue => e
      nil
    end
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

  # Evidence-only search: runs blast + condense without extraction or judgment.
  # Used by SearchEvidenceTool for hybrid fact-checking where Claude Code
  # extracts and judges claims natively.
  #
  # @param claims_input [Array<Hash>] Claims with keys: "text", "category",
  #   "context_sentence", "has_existing_link" (optional), "existing_link_url" (optional)
  # @return [Hash] { "claim_1" => { supporting:, contradicting:, best_source_url:,
  #   best_source_title:, best_source_type:, raw_sources: [...] } }
  def search_evidence(claims_input)
    timeout = (config[:concurrency_timeout] || 30).to_i
    acquired = SEMAPHORE.try_acquire(1, timeout)
    raise "Evidence search is busy — other fact-checks are running. Please try again in a moment." unless acquired

    begin
      # Normalize input claims to internal format
      claims = claims_input.map.with_index(1) do |c, i|
        c = c.is_a?(Hash) ? c.stringify_keys : {}
        {
          id: "claim_#{i}",
          text: c["text"].to_s,
          category: c["category"].to_s,
          context_sentence: c["context_sentence"].to_s,
          has_existing_link: c["has_existing_link"] == true,
          existing_link_url: c["existing_link_url"].to_s,
          risk_tier: "high"
        }
      end.reject { |c| c[:text].blank? }

      return {} if claims.empty?

      # Pre-blast: fetch embedded tweet content
      @embedded_tweet_texts = fetch_embedded_tweets

      # Parallel evidence blast
      evidence = parallel_evidence_blast(claims, embedded_tweets: @embedded_tweet_texts)

      # Haiku condense
      condensed = condense_evidence(claims, evidence)

      # Fallback if condensation failed
      if condensed.empty? && evidence.any? { |_, v| v[:sources].present? }
        condensed = build_fallback_condensed(evidence)
      end

      # Merge raw sources into condensed result, back-fill best_source_type
      result = {}
      claims.each do |claim|
        cid = claim[:id]
        cond = condensed[cid] || {}
        raw = evidence[cid] || { sources: [] }

        # Look up which evidence source found the best_source_url
        best_url = cond[:best_source_url].presence || cond["best_source_url"].presence
        matched_source = (raw[:sources] || []).find { |s| s[:url] == best_url }
        best_source_type = matched_source&.dig(:source) || "unknown"

        result[cid] = {
          supporting: (cond[:supporting].presence || cond["supporting"].presence).to_s,
          contradicting: (cond[:contradicting].presence || cond["contradicting"].presence).to_s,
          best_source_url: best_url.to_s,
          best_source_title: (cond[:best_source_title].presence || cond["best_source_title"].presence).to_s,
          best_source_type: best_source_type,
          raw_sources: (raw[:sources] || []).map { |s| { title: s[:title], url: s[:url], content: s[:content]&.truncate(500), score: s[:score], source: s[:source] } }
        }
      end

      result
    ensure
      SEMAPHORE.release
    end
  end

  private

  def run_pipeline
    # Log service availability for debugging
    @tool_log["started_at"] = Time.current.iso8601
    @tool_log["services"] = {
      "exa" => { "available" => WebSearchService.available? },
      "captain" => { "available" => CaptainService.available? },
      "grok" => { "available" => Rails.application.credentials.dig(:xai, :api_key).present? },
      "perplexity" => { "available" => PerplexityService.available? },
      "x_api" => { "available" => Rails.application.credentials.dig(:x, :bearer_token).present? }
    }
    log "[FactCheckService] Service availability: #{@tool_log["services"].map { |k, v| "#{k}=#{v["available"]}" }.join(", ")}"

    unless @tool_log["services"]["grok"]["available"]
      log "[FactCheckService] WARNING: Grok unavailable — attribution claims will have reduced evidence"
      @tool_log["services"]["grok"]["warning"] = "xAI API key not configured"
    end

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
    emit_progress("Extracting claims...")
    claims = extract_claims
    log "[FactCheckService] Found #{claims.size} claims"
    emit_progress("Found #{claims.size} claims")

    # Retry once if extraction returned 0 claims — Opus sometimes non-deterministically fails
    if claims.empty?
      log "[FactCheckService] 0 claims on first pass — retrying with reinforced prompt..."
      claims = retry_extraction
      @tool_log["extraction_retry"] = true
      log "[FactCheckService] Retry found #{claims.size} claims"
    end

    return empty_result("no_claims") if claims.empty?

    # DEBUG: claims list → @tool_log["claims"], count → @tool_log["claims_extracted"]
    @tool_log["claims_extracted"] = claims.size
    @tool_log["claims"] = claims.map { |c|
      { "id" => c[:id], "text" => c[:text].truncate(200), "category" => c[:category], "has_link" => c[:has_existing_link], "risk_tier" => c[:risk_tier] }
    }

    # ─── TRIAGE: prioritize claims by risk tier ───
    # Only blast high + medium risk claims. Low-risk claims (common knowledge,
    # restatements of cited sources) are auto-verified without evidence search.
    # This reduces 28 claims → ~12-15, cutting API calls from 140 → 60-75.
    blastable = claims.select { |c| c[:risk_tier].in?(%w[high medium]) }
    low_risk = claims.select { |c| c[:risk_tier] == "low" }

    # Cap blastable claims to prevent Exa rate limiting and excessive API costs
    if blastable.size > max_claims_per_blast
      blastable = blastable.first(max_claims_per_blast)
      log "[FactCheckService] Triage cap: #{claims.size - low_risk.size} high+medium → #{blastable.size} (capped at #{max_claims_per_blast})"
    end

    # Auto-verify low-risk claims (skip blast/condense/judge)
    auto_verified = low_risk.map { |c| build_auto_verified_item(c) }

    @tool_log["triage"] = {
      "total_claims" => claims.size,
      "blastable" => blastable.size,
      "low_risk_auto_verified" => low_risk.size,
      "tiers" => { "high" => claims.count { |c| c[:risk_tier] == "high" },
                   "medium" => claims.count { |c| c[:risk_tier] == "medium" },
                   "low" => low_risk.size }
    }
    log "[FactCheckService] Triage: #{blastable.size} to blast (#{claims.count { |c| c[:risk_tier] == "high" }} high, #{claims.count { |c| c[:risk_tier] == "medium" }} medium), #{low_risk.size} auto-verified"
    emit_progress("Checking #{blastable.size} high-priority claims...")

    # Parallel blast: search for evidence (only blastable claims)
    log "[FactCheckService] Parallel blast: searching #{blastable.size} claims..."
    evidence = parallel_evidence_blast(blastable, embedded_tweets: @embedded_tweet_texts)
    # DEBUG: per-claim results → @tool_log["evidence_blast"], Exa filtering → diag:{raw,after_blocked,after_dedup,final}
    log "[FactCheckService] Evidence gathered for #{evidence.count { |_, v| v[:sources].present? }} claims"

    # Call 1.5: Haiku condenses evidence (only blastable claims)
    log "[FactCheckService] Call 1.5: Haiku condensing evidence for #{blastable.size} claims..."
    emit_progress("Condensing evidence...")
    condensed = condense_evidence(blastable, evidence)
    log "[FactCheckService] Condensed #{condensed.size} claim evidence bundles"

    # Fallback: if condensation returned empty but blast had evidence, build
    # minimal condensed from raw blast (Perplexity preferred → highest-score).
    if condensed.empty?
      claims_with_evidence = evidence.count { |_, v| v[:sources].present? }
      if claims_with_evidence > 0
        condensed = build_fallback_condensed(evidence)
        log "[FactCheckService] Fallback condensation: built #{condensed.size} entries from raw blast"
        @tool_log["condensation_fallback"] = true
      end
    end

    # DEBUG: per-claim best sources → @tool_log["condensed_evidence"]
    @tool_log["condensed_evidence"] = condensed.transform_values { |v|
      { "supporting" => v[:supporting].to_s.truncate(200),
        "contradicting" => v[:contradicting].to_s.truncate(200),
        "best_source_url" => v[:best_source_url].presence,
        "best_source_title" => v[:best_source_title].presence }
    }

    # Call 2: Opus judges (only blastable claims — low-risk already auto-verified)
    log "[FactCheckService] Call 2: Opus judging #{blastable.size} claims..."
    emit_progress("Judging #{blastable.size} claims...")
    items = judge_claims(blastable, condensed, evidence)
    # DEBUG: if 0 items → @tool_log["judgment_empty"], @tool_log["judgment_debug"] (response type + text preview)
    log "[FactCheckService] Produced #{items.size} items"

    # Backfill evidence on items where judge left source_url empty
    attach_evidence_to_items(items, evidence, condensed)

    # Merge auto-verified low-risk items into the result
    items.concat(auto_verified) if auto_verified.any?

    # Post-judgment filters: suppress low-quality advisory items
    items = apply_post_judgment_filters(items, claims, condensed)
    # DEBUG: filter stats → @tool_log["filters_applied"], auto-flag count → @tool_log["auto_flagged"]

    # Position annotation: match items to body lines for diff view
    items = annotate_positions(items)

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
      tool_choice: { type: "tool", name: "report_claims" },
      max_tokens: 16384
    )
    extraction_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: extraction_duration_ms)
      EvalLogger.llm_complete("FactCheckService (extraction)", duration_s: Time.current - llm_start)
    end

    @tool_log["llm_calls"] << {
      "phase" => "extraction", "model" => "opus", "started_at" => llm_start.iso8601,
      "duration_ms" => extraction_duration_ms,
      "input_tokens" => response.dig(:metadata, :input_tokens),
      "output_tokens" => response.dig(:metadata, :output_tokens),
      "stop_reason" => response[:stop_reason]
    }

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.deep_stringify_keys : {}

    (input["claims"] || []).map.with_index(1) do |claim, i|
      {
        id: "claim_#{i}",
        text: claim["text"].to_s,
        category: claim["category"].to_s,
        context_sentence: claim["context_sentence"].to_s,
        has_existing_link: claim["has_existing_link"] == true,
        existing_link_url: claim["existing_link_url"].to_s,
        risk_tier: %w[high medium low].include?(claim["risk_tier"]) ? claim["risk_tier"] : "medium"
      }
    end.reject { |c| c[:text].blank? }
  end

  # ─────────────────────────────────────────────────────────────
  # EXTRACTION RETRY: reinforced prompt when first pass returns 0
  # ─────────────────────────────────────────────────────────────

  def retry_extraction
    reinforced_prompt = <<~PROMPT
      IMPORTANT: A previous extraction attempt returned ZERO claims, which is incorrect.
      This post contains specific numbers, statistics, percentages, dates, dollar amounts,
      vote tallies, and attributed statements. You MUST extract ALL verifiable factual claims.
      Do NOT return an empty list — look carefully for every specific, verifiable statement.

      #{extraction_prompt}
    PROMPT

    messages = [{ role: :user, content: reinforced_prompt }]
    tools = [extraction_tool]

    llm_start = Time.current
    response = @opus.chat(
      messages: messages,
      tools: tools,
      tool_choice: { type: "tool", name: "report_claims" },
      max_tokens: 16384
    )
    retry_duration_ms = ((Time.current - llm_start) * 1000).round

    @tool_log["llm_calls"] << {
      "phase" => "extraction_retry", "model" => "opus", "started_at" => llm_start.iso8601,
      "duration_ms" => retry_duration_ms,
      "input_tokens" => response.dig(:metadata, :input_tokens),
      "output_tokens" => response.dig(:metadata, :output_tokens),
      "stop_reason" => response[:stop_reason]
    }

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.deep_stringify_keys : {}

    (input["claims"] || []).map.with_index(1) do |claim, i|
      {
        id: "claim_#{i}",
        text: claim["text"].to_s,
        category: claim["category"].to_s,
        context_sentence: claim["context_sentence"].to_s,
        has_existing_link: claim["has_existing_link"] == true,
        existing_link_url: claim["existing_link_url"].to_s,
        risk_tier: %w[high medium low].include?(claim["risk_tier"]) ? claim["risk_tier"] : "medium"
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

    raise "X API not available" unless @x_api
    tweet_ids = tweet_urls.map { |_, id| id }.uniq
    tweets = @x_api.fetch_tweets(tweet_ids)

    # Build URL → {text:, author:} map
    tweet_map = {}
    tweets.each do |tweet|
      tweet_map[tweet["id"]] = {
        text: @x_api.full_text(tweet),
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

    # Priority-sort claims before capping: attribution/specifics first (most
    # important to verify), linked claims last (already have source evidence).
    sorted = claims.sort_by do |c|
      if c[:has_existing_link]
        2  # already linked — lowest priority for blast
      elsif %w[attribution statistic date_timeline entity].include?(c[:category].to_s)
        0  # high-value factual claims — blast first
      else
        1  # everything else
      end
    end
    capped = sorted.first(max_claims_per_blast)
    if sorted.size > capped.size
      log "[FactCheckService] Blast capped: #{sorted.size} → #{capped.size} claims (#{sorted.size - capped.size} deprioritized)"
    end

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
        ActiveRecord::Base.connection_pool.with_connection do
          sources = []
          embedded_tweet_count = 0
          exa_searched = false
          exa_count = 0
          exa_diag = nil
          captain_searched = false
          captain_count = 0
          grok_searched = false
          grok_count = 0
          perplexity_searched = false
          perplexity_count = 0
          perplexity_citations = 0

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
                build_search_query(claim), num_results: 3, include_content: true, category: "news"
              )
              raw_results = exa_result[:results] || []
              after_blocked = raw_results.reject { |r| blocked.any? { |d| r[:url]&.include?(d) } }
              after_dedup = after_blocked.reject { |r| @existing_urls.include?(r[:url]) }
              exa_sources = after_dedup
                .select { |r| r[:score].to_f >= min_score }
                .map { |r| { title: r[:title], url: r[:url], content: r[:content], score: r[:score], source: "exa" } }
              exa_count = exa_sources.size
              exa_diag = { raw: raw_results.size, after_blocked: after_blocked.size, after_dedup: after_dedup.size, final: exa_count }
              sources.concat(exa_sources)
            rescue => e
              log "[FactCheckService] Exa search failed for '#{claim[:text].truncate(50)}': #{e.message}"
            end
          end

          # Captain search — only for high-value factual claim categories, national outlets only
          captain_categories = %w[attribution statistic date_timeline entity]
          if CaptainService.available? && CaptainService.within_daily_limit? && captain_categories.include?(claim[:category].to_s)
            captain_searched = true
            begin
              raw_captain_query = build_search_query(claim)
              optimized_query = CaptainQueryOptimizer.optimize_with_llm(raw_captain_query)
              captain_result = CaptainService.search_all(
                optimized_query,
                limit_per_dataset: 1,
                caller_name: "fact_check",
                caller_context: "post_#{@post&.id}",
                metadata: { pre_optimization_query: raw_captain_query }
              )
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
              grok_results = grok.x_search(query: build_search_query(claim))
              grok_sources = grok_results.map { |r|
                { title: "@#{r[:author]}", url: r[:url], content: r[:text], score: 0.0, source: "grok" }
              }
              grok_count = grok_sources.size
              sources.concat(grok_sources)
            rescue => e
              log "[FactCheckService] Grok search failed for '#{claim[:text].truncate(50)}': #{e.message}"
            end
          end

          # Perplexity grounded verification (all claims — cheap + fast)
          if PerplexityService.available?
            perplexity_searched = true
            begin
              ppl_result = PerplexityService.verify_claim(claim[:text], context: claim[:context_sentence])
              if ppl_result[:answer].present?
                citation_url = ppl_result[:citations]&.first
                sources << { title: ppl_result[:citations]&.first || "Perplexity", url: citation_url,
                             content: ppl_result[:answer], score: 0.9, source: "perplexity" }
                perplexity_count = 1
                perplexity_citations = ppl_result[:citations]&.size || 0
              end
            rescue => e
              log "[FactCheckService] Perplexity failed for '#{claim[:text].truncate(50)}': #{e.message}"
            end
          end

          # Bundle source cross-reference (local, no API — searches primary + associated bundles)
          if @post&.all_bundles&.any?
            begin
              bundle_sources = search_bundle_sources(claim)
              sources.concat(bundle_sources)
            rescue => e
              log "[FactCheckService] Bundle cross-ref failed for '#{claim[:text].truncate(50)}': #{e.message}"
            end
          end

          # Cross-article consistency check (local DB, no API)
          # Only for claims with specific numbers/dates/percentages to bound cost
          if @post && claim[:text].match?(SPECIFICS_PATTERN)
            begin
              cross_sources = search_cross_article_evidence(claim)
              sources.concat(cross_sources)
            rescue => e
              log "[FactCheckService] Cross-article search failed for '#{claim[:text].truncate(50)}': #{e.message}"
            end
          end

          # Link validation for claims with existing links
          # x.com/twitter.com status URLs: check local XPost DB first, then X API (HEAD returns 403)
          # All other URLs: LinkValidatorService HEAD request
          link_status = nil
          if claim[:has_existing_link] && claim[:existing_link_url].present?
            begin
              tweet_id = XPost.extract_tweet_id(claim[:existing_link_url])
              if tweet_id
                xpost = XPost.find_by(tweet_id: tweet_id)
                xpost ||= XPost.retrieve(tweet_id) rescue nil
                link_status = xpost ? { reachable: true, status: 200 } : { reachable: false, status: 404 }
              else
                validation = LinkValidatorService.validate([claim[:existing_link_url]])
                link_status = validation[claim[:existing_link_url]]
              end
            rescue => e
              log "[FactCheckService] Link validation failed: #{e.message}"
            end
          end

          perplexity_log = { "searched" => perplexity_searched, "results" => perplexity_count, "citations" => perplexity_citations }
          if perplexity_searched && ppl_result && ppl_result[:answer].present?
            perplexity_log["answer_preview"] = ppl_result[:answer].truncate(500)
          end

          claim_logs << {
            "claim_id" => claim[:id], "claim_text" => claim[:text].truncate(100),
            "embedded_tweet" => { "matched" => embedded_tweet_count },
            "exa" => { "searched" => exa_searched, "results" => exa_count }.merge(exa_diag ? { "diag" => exa_diag } : {}),
            "captain" => { "searched" => captain_searched, "results" => captain_count },
            "grok" => { "searched" => grok_searched, "results" => grok_count },
            "perplexity" => perplexity_log,
            "link_validation" => link_status.present? ? "checked" : "skipped",
            "total_sources" => sources.size
          }

          [claim[:id], { sources: sources, link_status: link_status }]
        end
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
      tool_choice: { type: "tool", name: "condense_evidence" },
      max_tokens: 32768
    )
    condensation_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: condensation_duration_ms)
      EvalLogger.llm_complete("FactCheckService (condensation)", duration_s: Time.current - llm_start)
    end

    # Detect truncation — Haiku 4.5 supports 64K output tokens, so 32K should
    # be sufficient, but log a warning if we still hit the limit.
    if response[:stop_reason] == "max_tokens"
      log "[FactCheckService] WARNING: Condensation truncated (stop_reason=max_tokens, output_tokens=#{response.dig(:metadata, :output_tokens)})"
      @tool_log["condensation_truncated"] = true
    end

    @tool_log["llm_calls"] << {
      "phase" => "condensation", "model" => "haiku", "started_at" => llm_start.iso8601,
      "duration_ms" => condensation_duration_ms,
      "input_tokens" => response.dig(:metadata, :input_tokens),
      "output_tokens" => response.dig(:metadata, :output_tokens),
      "stop_reason" => response[:stop_reason]
    }

    tool_use = response.dig(:tool_use)&.first
    return {} unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.deep_stringify_keys : {}

    result = {}
    (input["condensed"] || []).each do |item|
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
  # FALLBACK CONDENSATION + EVIDENCE ATTACHMENT
  # ─────────────────────────────────────────────────────────────

  # When Haiku condensation fails (truncation, error), build minimal condensed
  # entries from raw blast evidence. Prefers Perplexity (grounded, cited), then
  # highest-score source.
  def build_fallback_condensed(evidence)
    result = {}
    evidence.each do |claim_id, ev|
      sources = ev[:sources]
      next if sources.blank?

      # Prefer Perplexity (grounded answers with citations), else highest score
      best = sources.find { |s| s[:source] == "perplexity" } ||
             sources.max_by { |s| s[:score].to_f }
      next unless best

      result[claim_id.to_s] = {
        supporting: best[:content].to_s.truncate(500),
        contradicting: "",
        best_source_url: best[:url].to_s,
        best_source_title: best[:title].to_s
      }
    end
    result
  end

  # Backfill source_url/source_title on items where the judge left them empty.
  # Tries condensed evidence first (higher quality), falls back to raw blast.
  def attach_evidence_to_items(items, evidence, condensed)
    attached = 0
    items.each do |item|
      next if item["source_url"].present?
      claim_id = item["claim_id"].to_s

      # Try condensed evidence first (dual-key access)
      ev = condensed[claim_id] || condensed[claim_id.to_i] || {}
      url = ev[:best_source_url].presence || ev["best_source_url"].presence
      title = ev[:best_source_title].presence || ev["best_source_title"].presence

      # Fall back to raw blast Perplexity evidence
      if url.blank?
        raw = evidence[claim_id] || evidence[claim_id.to_i] || { sources: [] }
        best = raw[:sources]&.find { |s| s[:source] == "perplexity" } ||
               raw[:sources]&.max_by { |s| s[:score].to_f }
        if best
          url = best[:url].to_s.presence
          title = best[:title].to_s.presence
        end
      end

      if url.present?
        item["source_url"] = url
        item["source_title"] = title if title.present?
        attached += 1
      end
    end
    if attached > 0
      log "[FactCheckService] Evidence attached to #{attached} items"
      @tool_log["evidence_attached"] = attached
    end
  end

  # ─────────────────────────────────────────────────────────────
  # CALL 2: Opus judges claims
  # ─────────────────────────────────────────────────────────────

  def judge_claims(claims, condensed, evidence = {})
    judge_messages = [{ role: :user, content: judgment_prompt(claims, condensed, evidence) }]
    judge_tools = [judgment_tool]

    if defined?(EvalLogger)
      EvalLogger.llm_start("FactCheckService", phase: "judgment")
      EvalLogger.llm_input(system: nil, messages: judge_messages, tools: judge_tools)
    end

    llm_start = Time.current
    response = @opus.chat(
      messages: judge_messages,
      tools: judge_tools,
      tool_choice: { type: "tool", name: "report_fact_check" },
      max_tokens: 16384
    )
    judgment_duration_ms = ((Time.current - llm_start) * 1000).round

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: judgment_duration_ms)
      EvalLogger.llm_complete("FactCheckService (judgment)", duration_s: Time.current - llm_start)
    end

    @tool_log["llm_calls"] << {
      "phase" => "judgment", "model" => "opus", "started_at" => llm_start.iso8601,
      "duration_ms" => judgment_duration_ms,
      "input_tokens" => response.dig(:metadata, :input_tokens),
      "output_tokens" => response.dig(:metadata, :output_tokens),
      "stop_reason" => response[:stop_reason]
    }

    tool_use = response.dig(:tool_use)&.first
    unless tool_use
      log "[FactCheckService] WARNING: Judge returned no tool_use for #{claims.size} claims"
      log "[FactCheckService] Response keys: #{response.keys}" if response.is_a?(Hash)
      @tool_log["judgment_empty"] = true
      text_content = response.is_a?(Hash) ? response[:content]&.first : nil
      @tool_log["judgment_debug"] = {
        "response_type" => text_content&.dig(:type) || "unknown",
        "text_preview" => text_content&.dig(:text).to_s.truncate(500),
        "stop_reason" => response.is_a?(Hash) ? response[:stop_reason] : nil
      }
      return []
    end

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.deep_stringify_keys : {}

    items = (input["items"] || []).map.with_index(1) do |item, i|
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

    if items.empty? && claims.any?
      log "[FactCheckService] WARNING: Judge tool_use had 0 items for #{claims.size} claims"
      @tool_log["judgment_empty"] = true
    end

    items
  end

  # ─────────────────────────────────────────────────────────────
  # POST-JUDGMENT FILTERS
  # ─────────────────────────────────────────────────────────────

  def apply_post_judgment_filters(items, claims, condensed = {})
    original_count = items.size

    # Build claim lookup by ID for O(1) access
    claims_by_id = claims.index_by { |c| c[:id] }

    # Filter 0: Self-referencing source detection
    # Claims citing garryslist.org articles are not externally sourced.
    # Strip has_existing_link so downstream filters treat them as unsourced.
    claims.each do |claim|
      next unless claim[:has_existing_link] && self_referencing_url?(claim[:existing_link_url])
      claim[:has_existing_link] = false
      claim[:_self_referencing] = true
      log "[FactCheckService] Self-referencing source detected: #{claim[:existing_link_url]}"
    end

    # Downgrade judge verdicts on self-referencing claims
    items.each do |item|
      claim = claims_by_id[item["claim_id"]]
      next unless claim&.dig(:_self_referencing)
      next unless item["type"] == "verified" && item["severity"] == "green"
      item["type"] = "advisory"
      item["severity"] = "yellow"
      item["category"] = "self_reference"
      item["commentary"] = "This claim cites another Garry's List article, not original reporting. Consider linking to the primary source. Original: #{item["commentary"]}"
      log "[FactCheckService] Downgraded self-referencing claim: #{item["claim_id"]}"
    end

    # Filter 1: Suppress advisory items where claim has working existing link
    items = items.reject do |item|
      next false unless item["type"] == "advisory" && item["severity"] == "yellow"
      claim = claims_by_id[item["claim_id"]]
      next false unless claim&.dig(:has_existing_link)
      log "[FactCheckService] Filtered: advisory '#{item["commentary"].to_s.truncate(60)}' — has existing link"
      true
    end

    # Filter 2: Drop advisory items with confidence below threshold (per-category)
    # Exception: auto-flagged items (fc_auto_*) bypass this filter
    conf_config = config[:min_advisory_confidence]
    default_conf = if conf_config.is_a?(Hash)
      (conf_config[:default] || conf_config["default"] || 0.6).to_f
    else
      (conf_config || 0.6).to_f
    end
    items = items.reject do |item|
      next false unless item["type"] == "advisory"
      next false if item["id"].to_s.start_with?("fc_auto_")
      cat = item["category"].to_s
      min_conf = if conf_config.is_a?(Hash)
        (conf_config[cat.to_sym] || conf_config[cat] || default_conf).to_f
      else
        default_conf
      end
      next false if item["confidence"].to_f >= min_conf
      log "[FactCheckService] Filtered: advisory '#{item["commentary"].to_s.truncate(60)}' — confidence #{item["confidence"]} < #{min_conf} (#{cat})"
      true
    end

    # Normalize: uncited items must be advisory/yellow UNLESS already verified/green.
    # verified + uncited = well-known fact with no inline link → stay green.
    # actionable/red + uncited = LLM misuse → force advisory/yellow.
    items.each do |item|
      next unless item["category"] == "uncited"
      next if item["type"] == "verified"
      item["type"] = "advisory"
      item["severity"] = "yellow"
    end

    # Promote: advisory/uncited with evidence → verified/green
    # Safety net for when Opus ignores rule 4b and marks advisory despite evidence existing.
    # Uses dual-key access (matches auto_flag_unsourced_specifics pattern).
    promoted_count = 0
    items.each do |item|
      next unless item["type"] == "advisory" && item["category"].in?(%w[uncited unsourced])
      ev = condensed[item["claim_id"].to_s] || condensed[item["claim_id"]] || {}
      found_url = ev[:best_source_url].presence || ev["best_source_url"].presence
      next unless found_url
      # Guard: Haiku condensation always populates best_source_url even for tangential
      # results, so check whether supporting text actually contains real evidence.
      supporting = (ev[:supporting].presence || ev["supporting"].presence).to_s
      has_real_evidence = supporting.length > 20 &&
        !supporting.match?(/\ANo\b.*\bevidence\b/im)
      # unsourced + no real evidence → don't promote (claim unconfirmed)
      next if item["category"] == "unsourced" && !has_real_evidence
      item["type"] = "verified"
      item["severity"] = "green"
      # For uncited (LLM-confirmed true), always attach the URL as its citation.
      # For unsourced, only attach when supporting evidence actually confirms the claim.
      item["source_url"] ||= found_url if item["category"] == "uncited" || has_real_evidence
      promoted_count += 1
      item["category"] = "uncited"  # normalize unsourced→uncited (confirmed true, just needs link)
      log "[FactCheckService] Promoted advisory/uncited → verified/green: #{item["claim_id"]} (evidence: #{found_url})"
    end
    @tool_log["promoted_count"] = promoted_count if promoted_count > 0

    # Auto-flag: catch unsourced specific claims that the LLM skipped
    items = auto_flag_unsourced_specifics(items, claims, condensed)

    # Detect malformed markdown links in the post body
    items = detect_malformed_links(items)

    # Dedup: collapse items sharing the same context_sentence, then consolidate same-paragraph advisories
    items = deduplicate_items(items)

    # Cap: keep most important items if over limit
    max_final = config[:max_items_final]
    if max_final && items.size > max_final
      pre_cap = items.size
      items = priority_sort(items).first(max_final)
      log "[FactCheckService] Capped items: #{pre_cap} → #{max_final}"
    end

    filtered_count = original_count - items.size
    auto_flagged = @tool_log["auto_flagged"] || 0
    log "[FactCheckService] Post-judgment filters: #{filtered_count} items filtered, #{auto_flagged} auto-flagged (#{original_count} → #{items.size})" if filtered_count != 0 || auto_flagged > 0

    @tool_log["filters_applied"] = {
      "original_count" => original_count,
      "final_count" => items.size,
      "filtered_count" => [original_count - items.size + auto_flagged, 0].max,
      "auto_flagged" => auto_flagged,
      "deduped_count" => @tool_log["deduped_count"] || 0,
      "min_advisory_confidence" => default_conf
    }

    items
  end

  def self_referencing_url?(url)
    return false if url.blank?
    host = AppConstants.site_host || "garryslist.org"
    uri = URI.parse(url) rescue nil
    return false unless uri&.host
    uri.host == host || uri.host == "www.#{host}"
  end

  SPECIFICS_PATTERN = /(\$[\d,.]+|\d+%|\d{4}|\d+-\d+\s+vote|\d+\.\d+\s+million|\d+\.\d+\s+billion)/

  def auto_flag_unsourced_specifics(items, claims, condensed = {})
    judged_claim_ids = items.map { |i| i["claim_id"] }.to_set

    claims.each do |claim|
      next if judged_claim_ids.include?(claim[:id])
      next if claim[:has_existing_link]
      next unless claim[:text].match?(SPECIFICS_PATTERN)

      # Surface evidence URLs from condensation when available
      ev = condensed[claim[:id].to_s] || condensed[claim[:id]] || {}
      found_url = (ev[:best_source_url].presence || ev["best_source_url"].presence)
      found_title = (ev[:best_source_title].presence || ev["best_source_title"].presence)

      commentary = if found_url
        "Unsourced: \"#{claim[:text].truncate(120)}\" — no inline citation. Consider adding: [#{found_title || 'source'}](#{found_url})"
      else
        "Unsourced: \"#{claim[:text].truncate(120)}\" — no inline citation or supporting evidence found. Consider adding a source link."
      end

      log "[FactCheckService] Auto-flagging unjudged specific claim: #{claim[:text].truncate(60)}#{found_url ? " (evidence: #{found_url})" : ""}"
      items << {
        "id" => "fc_auto_#{claim[:id]}",
        "claim_id" => claim[:id],
        "confidence" => 0.5,
        "type" => "advisory",
        "severity" => "yellow",
        "category" => "unsourced",
        "commentary" => commentary,
        "current_text" => nil,
        "proposed_text" => nil,
        "source_url" => found_url,
        "source_title" => found_title,
        "context_sentence" => claim[:context_sentence].to_s
      }

      @tool_log["auto_flagged"] = (@tool_log["auto_flagged"] || 0) + 1
    end

    items
  end

  # Malformed markdown link patterns:
  #   nested_brackets:  [[text]](url) — extra brackets around link text
  #   stacked_links:    [text](url1)](url2) — two links fused together
  #   extra_close:      [text]](url) — extra closing bracket
  #   extra_open:       [[text](url) — extra opening bracket
  MALFORMED_LINK_PATTERNS = {
    "nested_brackets" => /\[\[([^\]]+)\]\]\((https?:\/\/[^)]+)\)/,
    "stacked_links" => /(\[[^\]]+\]\([^)]+\))\]\(([^)]+)\)/,
    "extra_close_bracket" => /(?<!\[)\[([^\]\[]+)\]\]\((https?:\/\/[^)]+)\)/,
    "extra_open_bracket" => /\[\[([^\]]+)\](?!\])\((https?:\/\/[^)]+)\)/
  }.freeze

  def detect_malformed_links(items)
    return items if @body.blank?

    # Strip fenced code blocks to avoid false positives
    body_no_code = @body.gsub(/```.*?```/m, "")

    fmt_count = 0
    MALFORMED_LINK_PATTERNS.each do |pattern_name, regex|
      body_no_code.scan(regex) do |match|
        full_match = Regexp.last_match[0]

        # Extract context: the line containing the match
        line = body_no_code.lines.find { |l| l.include?(full_match) } || full_match
        context_sentence = line.strip.truncate(200)

        # Generate proposed fix based on pattern type
        proposed = case pattern_name
        when "nested_brackets"
          "[#{match[0]}](#{match[1]})"
        when "extra_close_bracket"
          "[#{match[0]}](#{match[1]})"
        when "extra_open_bracket"
          "[#{match[0]}](#{match[1]})"
        else
          full_match # stacked_links — too ambiguous to auto-fix
        end

        fmt_count += 1
        items << {
          "id" => "fc_fmt_#{fmt_count}",
          "claim_id" => nil,
          "confidence" => 0.95,
          "type" => "advisory",
          "severity" => "yellow",
          "category" => "formatting",
          "commentary" => "Malformed markdown link (#{pattern_name}): #{full_match.truncate(100)}",
          "current_text" => full_match,
          "proposed_text" => proposed == full_match ? nil : proposed,
          "source_url" => nil,
          "source_title" => nil,
          "context_sentence" => context_sentence
        }

        log "[FactCheckService] Malformed link detected (#{pattern_name}): #{full_match.truncate(80)}"
      end
    end

    @tool_log["malformed_links_found"] = fmt_count if fmt_count > 0
    items
  end

  # ─────────────────────────────────────────────────────────────
  # DEDUP: collapse duplicate items in two passes
  #
  #   Pass 1: same context_sentence (different sub-claims from same sentence)
  #   Pass 2: same current_text + proposed_text (different sentences, same fix)
  #
  # Keeps highest-priority item per group:
  #   type:     actionable > advisory > verified
  #   severity: red > yellow > green
  #   tiebreak: highest confidence
  # ─────────────────────────────────────────────────────────────

  def deduplicate_items(items)
    dedup_count = 0

    # Pass 1: group by context_sentence
    groups = items.group_by { |i| i["context_sentence"].to_s.strip }
    pass1 = []
    groups.each do |context, group|
      if group.size == 1 || context.blank?
        pass1.concat(group)
        next
      end
      keeper = priority_sort(group).first
      pass1 << keeper
      dedup_count += group.size - 1
      log "[FactCheckService] Deduped (context): kept #{keeper["id"]}, dropped #{(group - [keeper]).map { |i| i["id"] }.join(", ")}"
    end

    # Pass 2: group by current_text + proposed_text (catches identical patches from different sentences)
    patch_groups = pass1.group_by { |i|
      ct = i["current_text"].to_s.strip
      pt = i["proposed_text"].to_s.strip
      ct.present? && pt.present? ? "#{ct}\0#{pt}" : nil
    }
    pass2 = []
    patch_groups.each do |key, group|
      if group.size == 1 || key.nil?
        pass2.concat(group)
        next
      end
      keeper = priority_sort(group).first
      pass2 << keeper
      dedup_count += group.size - 1
      log "[FactCheckService] Deduped (patch): kept #{keeper["id"]}, dropped #{(group - [keeper]).map { |i| i["id"] }.join(", ")}"
    end

    # Pass 3: consolidate advisory items from same body paragraph
    paragraphs = @body.to_s.split(/\n\n+/)
    find_para_idx = ->(ctx) {
      return nil if ctx.blank?
      search = ctx.strip.truncate(80, omission: "")
      paragraphs.index { |p| p.include?(search) }
    }

    para_groups = pass2.group_by { |i|
      next nil unless i["type"] == "advisory"
      find_para_idx.call(i["context_sentence"])
    }
    pass3 = []
    para_groups.each do |key, group|
      if group.size <= 2 || key.nil?
        pass3.concat(group)
        next
      end
      keeper = priority_sort(group).first
      others = group - [keeper]
      notes = others.first(3).map { |i| "• #{i["commentary"].to_s.truncate(120)}" }
      notes << "+ #{others.size - 3} more" if others.size > 3
      keeper["commentary"] = "#{keeper["commentary"]}\n\nRelated claims from same passage:\n#{notes.join("\n")}"
      pass3 << keeper
      dedup_count += others.size
      log "[FactCheckService] Consolidated (paragraph): kept #{keeper["id"]}, merged #{others.map { |i| i["id"] }.join(", ")}"
    end

    @tool_log["deduped_count"] = dedup_count
    pass3
  end

  # ─────────────────────────────────────────────────────────────
  # POSITION ANNOTATION: match items to body lines for diff view
  # ─────────────────────────────────────────────────────────────

  def annotate_positions(items)
    return items if @body.blank?

    items.each do |item|
      text = item["current_text"].presence || item["context_sentence"].presence
      next unless text

      idx = @body.index(text)
      next unless idx

      before = @body[0...idx]
      line = before.count("\n") + 1
      line_start = (before.rindex("\n") || -1) + 1
      col = idx - line_start + 1

      item["position"] = { "line" => line, "col" => col, "length" => text.length, "offset" => idx }
    end

    located = items.count { |i| i["position"] }
    log "[FactCheckService] Position annotation: #{located}/#{items.size} items located"
    @tool_log["positions"] = { "located" => located, "total" => items.size }

    items
  end

  # ─────────────────────────────────────────────────────────────
  # TRIAGE: auto-verified items for low-risk claims
  # ─────────────────────────────────────────────────────────────

  def build_auto_verified_item(claim)
    {
      "id" => "auto_#{claim[:id]}",
      "claim_id" => claim[:id],
      "confidence" => 1.0,
      "type" => "verified",
      "severity" => "green",
      "category" => "auto_verified",
      "commentary" => "Low-risk claim (#{claim[:category]}). Skipped evidence search.",
      "context_sentence" => claim[:context_sentence],
      "claim_text" => claim[:text],
      "current_text" => nil,
      "proposed_text" => nil,
      "source_url" => claim[:existing_link_url].presence,
      "source_title" => nil
    }
  end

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

  def emit_progress(message)
    @on_progress&.call(message)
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
      - A risk_tier assignment:
        * high: Specific numbers, statistics, dollar amounts, vote tallies, percentages,
          attributed quotes ("X said Y"), named entities doing specific things.
          These are claims that could embarrass or create liability if wrong.
        * medium: Dates, timelines, cause-effect relationships, policy names,
          general entity references.
        * low: Common knowledge, restatements of already-cited sources,
          trivially verifiable facts (e.g., "a neighbor called 911").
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
      Pick the single best source URL for each claim. Return the URL even when the evidence is
      circumstantial or indirect (same topic, same people, same event). Only return empty when
      NO search result is even tangentially relevant to this specific claim.

      #{claim_blocks}
    PROMPT
  end

  def judgment_prompt(claims, condensed, evidence = {})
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
        You are in EDITOR mode. Report a finding for EVERY claim — do not skip any.
        For actionable items (factual errors, misattributions, etc.),
        provide current_text (exact substring from the post) and proposed_text (corrected version).
        For advisory items (unsourced but likely accurate), provide commentary only.
        For verified items, confirm with source and include source_url.
      MODE
    end

    claims_with_evidence = claims.map do |claim|
      ev = condensed[claim[:id]] || {}
      blast = evidence[claim[:id]] || {}
      link_status_text = ""
      if blast[:link_status].present?
        ls = blast[:link_status]
        reachable = ls[:reachable] || ls["reachable"]
        status_code = ls[:status] || ls["status"]
        link_status_text = "Link check: #{claim[:existing_link_url]} — #{reachable ? 'reachable' : 'BROKEN'} (HTTP #{status_code})"
      end
      <<~CLAIM
        Claim [#{claim[:id]}]: #{claim[:text]}
        Context: #{claim[:context_sentence]}
        Category: #{claim[:category]}
        Has link: #{claim[:has_existing_link]}
        #{link_status_text}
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

      Categories: factual_error, libel_risk, broken_link, misattribution, unsourced, uncited, person_org_error
      - "unsourced" = claim cannot be confirmed (evidence absent/inconclusive AND you don't know if it's true)
      - "uncited" = claim is factually correct (you are confident) but the post lacks an inline citation link

      CALIBRATION RULES (follow these strictly):
      1. REPORT A VERDICT FOR EVERY CLAIM. Every claim_id must appear in your output with a type (actionable, advisory, or verified) and severity (red, yellow, green). Do not skip claims.
      2. Embedded tweets ({{tweet:URL}}) ARE primary sources. If a claim cites an embedded tweet, it IS sourced — mark as verified/green unless the claim misquotes the tweet.
      3. Claims with working markdown links are SOURCED. Default to verified/green unless evidence contradicts the linked source.
      4. Widely-known, easily-verifiable facts → verified/green even without external evidence.
         Examples: "Nixon resigned in 1974", "the Berlin Wall fell in 1989", "Walter Duranty won a
         Pulitzer Prize for NYT coverage of the Soviet Union", "revolutionary courts executed hundreds
         after the 1979 Iranian revolution", "US Ambassador Sullivan described Khomeini's potential
         role as Gandhi-like." If you KNOW a fact is true from your training data and it is
         uncontroversial among historians, mark it verified/green with commentary noting "widely
         documented." Do NOT mark a well-known fact as advisory/yellow just because the post lacks
         an inline link.
      4b. EVIDENCE-BACKED CLAIMS → verified/green. When the evidence section for a claim
         contains a best_source_url AND your own analysis confirms the claim is accurate,
         mark as verified/green (with category "uncited" if no inline link exists). The
         presence of supporting evidence from the search makes it verified — do not mark
         as advisory/yellow just because the post itself lacks an inline citation link.
         The evidence blast already found the source; note it in source_url for the editor.
      5. UNSOURCED SPECIFICS MUST BE FLAGGED. Any claim containing specific numbers, dollar amounts, percentages, dates, vote tallies, or named statistics that lacks an inline citation or supporting evidence → advisory/yellow with category "unsourced". The reader deserves to know which claims are unverified.
      5b. CROSS-ARTICLE CONSISTENCY. If evidence tagged as "internal_cross_reference" shows a different number, date, or fact for the same entity compared to this post's claim, flag as advisory/yellow with both values noted (e.g., "This post says 96 units but a previous post reported 120 units"). This helps editors catch inconsistencies across articles.
      6. When evidence is absent or inconclusive, the correct response is advisory/yellow — NOT to skip the claim. "No evidence found" means the claim is unsourced, which is itself worth flagging.
      6b. UNCITED vs UNSOURCED distinction. When a claim is factually correct (you are confident
         it is true) but the post does not include an inline citation link, use category "uncited"
         (not "unsourced"). Reserve category "unsourced" for claims you genuinely cannot confirm —
         where the evidence is absent or inconclusive AND you don't know from your own knowledge
         whether it's true. "Uncited" = true but needs a link. "Unsourced" = can't tell if true.
      7. Reserve red/actionable for: (a) evidence CONTRADICTS the claim (wrong number, wrong date),
         (b) MISATTRIBUTION — quote or action attributed to the wrong person, (c) libel risk, (d) broken link.
         For red/actionable items, ALWAYS provide current_text (exact substring from the POST BODY section below)
         and proposed_text (the corrected version). current_text MUST appear verbatim in the post body.
      8. Verified items are valuable — they show the editor which claims check out. For verified claims, include the source_url when available.
      9. USE YOUR KNOWLEDGE. When external evidence is absent but you confidently know a claim is wrong
         (e.g., wrong person, wrong date, wrong organization), flag it as red/actionable with confidence 0.8+.
         MISATTRIBUTIONS are especially critical: if a quote or policy action is attributed to the wrong
         person (e.g., attributed to a Governor when it was actually a Mayor's initiative, or wrong founding
         year for a company), mark as red/actionable with category "misattribution" and provide
         current_text/proposed_text. Do NOT hedge with advisory/yellow when you are confident about the error.
         Similarly, if a link is shown as BROKEN in the "Link check" field, flag it as red/actionable with
         category "broken_link".
      10. SELF-CONSISTENCY CHECK. If your commentary says a claim is "well-documented", "widely cited",
         "well-established", or "well-known", your verdict MUST be verified/green — not advisory/yellow.
         Do not contradict your own analysis.

      Confidence scoring rubric (confidence = how sure you are about YOUR VERDICT, not the claim):
      - 0.9-1.0: Certain — evidence directly confirms or contradicts; or claim is obviously unsourced
      - 0.7-0.8: High — strong evidence supports your verdict; or claim clearly lacks citation; or claim is true but uncited (you are confident in the fact, just noting the missing link)
      - 0.5-0.6: Moderate — some evidence but incomplete
      - 0.3-0.4: Low — genuinely unsure what verdict to assign
      IMPORTANT: When a claim has NO inline link and NO evidence was found, your verdict
      "unsourced/advisory" is CERTAIN — use confidence 0.7-0.8, not 0.3. You are confident
      it IS unsourced. Low confidence means you don't know what to say, not that the claim is uncertain.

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
                existing_link_url: { type: "string", description: "URL of existing link, if any" },
                risk_tier: { type: "string", enum: %w[high medium low],
                  description: "Risk tier: high = specific numbers/stats/quotes that could be wrong and create liability, " \
                               "medium = dates/policies/cause-effect, low = common knowledge/restatements of cited sources" }
              },
              required: %w[text category context_sentence has_existing_link risk_tier]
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
                # Keep in sync: judgment_prompt categories list + fact_check.html.erb rendering
                category: { type: "string", enum: %w[factual_error libel_risk broken_link misattribution unsourced uncited person_org_error self_reference formatting] },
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
  # PRIORITY SORT: shared ordering for dedup + cap
  #   actionable > advisory > verified, red > yellow > green,
  #   then highest confidence
  # ─────────────────────────────────────────────────────────────

  TYPE_PRIORITY = { "actionable" => 0, "advisory" => 1, "verified" => 2 }.freeze
  SEVERITY_PRIORITY = { "red" => 0, "yellow" => 1, "green" => 2 }.freeze

  def priority_sort(items)
    items.sort_by { |i|
      [TYPE_PRIORITY[i["type"]] || 9, SEVERITY_PRIORITY[i["severity"]] || 9, -(i["confidence"].to_f)]
    }
  end

  # ─────────────────────────────────────────────────────────────
  # BUNDLE SOURCE CROSS-REFERENCE
  # ─────────────────────────────────────────────────────────────

  def search_bundle_sources(claim)
    bundle_content = load_bundle_content
    return [] if bundle_content.empty?

    results = []
    claim_terms = claim[:text].downcase.split(/\s+/).select { |t| t.length > 3 }
    return [] if claim_terms.empty?

    bundle_content.each do |entry|
      content_lower = entry[:content].downcase
      matches = claim_terms.count { |term| content_lower.include?(term) }
      min_matches = [2, (claim_terms.size * 0.4).ceil].max

      if matches >= min_matches
        results << {
          title: entry[:title],
          url: entry[:url],
          content: entry[:content].truncate(500),
          score: 0.8,
          source: "bundle"
        }
      end
    end

    results.first(2)
  end

  def load_bundle_content
    @bundle_content_cache ||= begin
      bundles = @post&.all_bundles || []
      return [] if bundles.empty?

      # Eager load to prevent N+1 (follows PostPromptBuilder pattern)
      loaded = ContentBundle.where(id: bundles.map(&:id))
                            .includes(:content_sources)
                            .to_a

      loaded.flat_map(&:content_sources).uniq.filter_map do |cs|
        content = cs.ai_readable_content
        next unless content.present? && content.length > 50
        { title: cs.title.presence || cs.source_url, url: cs.source_url, content: content }
      end
    end
  end

  # ─────────────────────────────────────────────────────────────
  # CROSS-ARTICLE FACTUAL CONSISTENCY
  # Searches other published posts for the same entity/topic
  # to catch contradictions (e.g., "96 units" vs "120 units")
  # ─────────────────────────────────────────────────────────────

  def search_cross_article_evidence(claim)
    return [] unless @post

    # Extract the specific value(s) from the claim
    specifics = claim[:text].scan(SPECIFICS_PATTERN).flatten
    return [] if specifics.empty?

    # Extract significant terms (>3 chars, not the number itself) for entity matching
    terms = claim[:text].downcase.split(/\s+/)
      .select { |t| t.length > 3 }
      .reject { |t| t.match?(/\A[\d$%,.]+\z/) }
      .first(5)
    return [] if terms.empty?

    # Query: published posts mentioning at least one specific + one term
    # Use the first specific value for the primary filter
    primary_specific = specifics.first
    matching_posts = Post.published
      .where.not(id: @post.id)
      .where("structured_content->>'body' ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(primary_specific)}%")
      .limit(5)
      .select(:id, :title, :structured_content)

    results = []
    matching_posts.each do |other_post|
      body = other_post.structured_content&.dig("body")
      next unless body.present?

      # Find sentences containing the specific value
      relevant_sentences = body.split(/[.!?]\s+/).select { |s|
        s.include?(primary_specific) && terms.any? { |t| s.downcase.include?(t) }
      }.first(2)

      next if relevant_sentences.empty?

      results << {
        title: other_post.title || "Post ##{other_post.id}",
        url: "/posts/#{other_post.to_param}",
        content: relevant_sentences.join(". ").truncate(500),
        score: 0.85,
        source: "internal_cross_reference"
      }
    end

    results.first(3)
  end

  # ─────────────────────────────────────────────────────────────
  # CONFIG
  # ─────────────────────────────────────────────────────────────

  def config
    @config ||= AppConstants.fact_check || {}
  end

  def max_claims_per_blast
    (config[:max_claims_per_blast] || 50).to_i
  end

  # Build a richer search query from claim text + context + post title.
  # Raw claim text like "voted 8-3" is too terse for web search.
  def build_search_query(claim)
    parts = [claim[:text]]
    # Add context sentence if substantively different from claim text
    ctx = claim[:context_sentence].to_s
    if ctx.present? && ctx != claim[:text] && ctx.length > claim[:text].length
      parts << ctx
    end
    parts << post_title if post_title.present?
    parts.join(" ").truncate(200)
  end

  def post_title
    @post_title ||= @body.lines.first&.gsub(/^#+\s*/, "")&.strip.presence
  end
end
