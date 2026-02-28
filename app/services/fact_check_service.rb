# Opus-powered fact-check pipeline that produces proposals for human review.
#
# 3-call pipeline:
#
#   Call 1: Opus extracts ALL claims ──────────────── ~15s
#        │
#        ▼
#   Parallel blast (configurable wall timeout, Concurrent::Promises):
#   ├─ Exa search per claim (include_content: true)
#   ├─ Captain search per claim (internal KB)
#   ├─ Grok x_search (tweet-tagged claims only)
#   └─ LinkValidator HEAD checks (existing links)
#        │
#        ▼
#   Call 1.5: ONE batch Haiku call ────────────────── ~2-3s
#   (extract supporting/contradicting sentences per claim)
#        │
#        ▼
#   Call 2: Opus judges condensed evidence ──────────── ~15-20s
#   (produces structured items, NOT applied corrections)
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
#   result # => { "items" => [...], "summary" => {...}, "ran_at" => ..., "duration_seconds" => ... }
#
class FactCheckService
  include VerboseLogging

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
      "duration_seconds" => duration
    )
  end

  private

  def run_pipeline
    # Gate checks
    word_count = @body.split(/\s+/).size
    if word_count < (config[:min_body_words] || 100)
      log "[FactCheckService] Body too short (#{word_count} words)"
      return empty_result("body_too_short")
    end

    # Call 1: Opus extracts ALL claims
    log "[FactCheckService] Call 1: Extracting claims with Opus..."
    claims = extract_claims
    log "[FactCheckService] Found #{claims.size} claims"

    return empty_result("no_claims") if claims.empty?

    # Parallel blast: search for evidence
    log "[FactCheckService] Parallel blast: searching #{[claims.size, max_claims_per_blast].min} claims..."
    evidence = parallel_evidence_blast(claims)
    log "[FactCheckService] Evidence gathered for #{evidence.count { |_, v| v[:sources].present? }} claims"

    # Call 1.5: Haiku condenses evidence
    log "[FactCheckService] Call 1.5: Haiku condensing evidence..."
    condensed = condense_evidence(claims, evidence)
    log "[FactCheckService] Condensed #{condensed.size} claim evidence bundles"

    # Call 2: Opus judges
    log "[FactCheckService] Call 2: Opus judging #{condensed.size} claims..."
    items = judge_claims(claims, condensed)
    log "[FactCheckService] Produced #{items.size} items"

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

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: ((Time.current - llm_start) * 1000).round)
      EvalLogger.llm_complete("FactCheckService (extraction)", duration_s: Time.current - llm_start)
    end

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
  # PARALLEL BLAST: Search for evidence
  # ─────────────────────────────────────────────────────────────

  def parallel_evidence_blast(claims)
    blast_timeout = (config[:blast_timeout] || 15).to_i
    blocked = config[:blocked_domains] || []
    min_score = config[:min_relevance_score] || 0.3

    # Cap claims for blast, prioritize by type
    capped = claims.first(max_claims_per_blast)

    futures = capped.map do |claim|
      Concurrent::Promises.future do
        sources = []

        # Exa search
        if WebSearchService.available?
          begin
            exa_result = WebSearchService.search(
              claim[:text], num_results: 3, include_content: true, category: "news"
            )
            exa_sources = (exa_result[:results] || [])
              .reject { |r| blocked.any? { |d| r[:url]&.include?(d) } }
              .reject { |r| @existing_urls.include?(r[:url]) }
              .select { |r| r[:score].to_f >= min_score }
              .map { |r| { title: r[:title], url: r[:url], content: r[:content], score: r[:score], source: "exa" } }
            sources.concat(exa_sources)
          rescue => e
            log "[FactCheckService] Exa search failed for '#{claim[:text].truncate(50)}': #{e.message}"
          end
        end

        # Captain search
        if CaptainService.available?
          begin
            captain_result = CaptainService.search_all(claim[:text], limit_per_dataset: 2)
            captain_sources = (captain_result[:results] || []).map do |r|
              { title: r[:title], url: r[:url], content: r[:snippet], score: 0.0, source: "captain" }
            end
            sources.concat(captain_sources)
          rescue => e
            log "[FactCheckService] Captain search failed for '#{claim[:text].truncate(50)}': #{e.message}"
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

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: ((Time.current - llm_start) * 1000).round)
      EvalLogger.llm_complete("FactCheckService (condensation)", duration_s: Time.current - llm_start)
    end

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

    if defined?(EvalLogger)
      EvalLogger.llm_output(response, duration_ms: ((Time.current - llm_start) * 1000).round)
      EvalLogger.llm_complete("FactCheckService (judgment)", duration_s: Time.current - llm_start)
    end

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    (input[:items] || []).map.with_index(1) do |item, i|
      {
        "id" => "fc_#{i}",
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

      Severity levels:
      - red: Factual error, libel risk, or broken critical link — must fix before publishing
      - yellow: Unsourced claim, weak attribution, or minor inaccuracy — should review
      - green: Verified claim with evidence — no action needed

      Item types:
      - actionable: Has a concrete correction (current_text → proposed_text)
      - advisory: Commentary only, no text replacement (e.g., "consider adding a source")
      - verified: Confirmed accurate by evidence

      Categories: factual_error, libel_risk, broken_link, misattribution, unsourced, person_org_error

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
              required: %w[type severity category commentary context_sentence]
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
