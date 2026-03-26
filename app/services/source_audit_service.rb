# Phase 3: Source Audit
#
# Scans a generated post body for specific factual claims (numbers, votes,
# dates, named events) that lack inline markdown links. Uses Haiku to extract
# claims, Exa (WebSearchService) to find sources, Haiku to propose patches,
# then safely applies them.
#
# Non-fatal: returns unchanged body on any failure. ~$0.08/post.
#
# Used by: PostGenerationCore (Phase 3 block after Phase 2 post-processing)
class SourceAuditService
  include VerboseLogging

  def initialize(body, existing_urls: [], post_id: nil)
    @body = body
    @existing_urls = Set.new(existing_urls)
    @post_id = post_id
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  # Returns { patched_body:, audit: { claims_found:, claims_sourced:, ... } }
  def audit
    # Gate checks
    unless config[:enabled]
      log "[SourceAuditService].audit - disabled via config"
      return skip_result("disabled")
    end

    unless WebSearchService.available?
      log "[SourceAuditService].audit - Exa unavailable, extracting claims only"
      return extract_claims_only
    end

    word_count = @body.split(/\s+/).size
    if word_count < config[:min_body_words]
      log "[SourceAuditService].audit - body too short (#{word_count} words < #{config[:min_body_words]})"
      return skip_result("body_too_short")
    end

    timing = {}

    # Step 1: Extract unsourced claims
    t1 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    claims = extract_claims
    timing[:extract_claims_ms] = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t1) * 1000).round
    log "[SourceAuditService].audit - #{claims.size} unsourced claims found"

    if claims.empty?
      return {
        patched_body: @body,
        audit: { claims_found: 0, claims_sourced: 0, searches_performed: 0, patches: [], warnings: [], timing: timing }
      }
    end

    # Step 2: Search Exa for sources (parallel)
    t2 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    search_results = search_for_sources(claims)
    timing[:search_sources_ms] = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t2) * 1000).round
    log "[SourceAuditService].audit - #{search_results.count { |_, v| v.present? }} claims matched"

    # Step 3: Propose patches
    matched_claims = claims.select { |c| search_results[c[:factual_core]].present? }
    t3 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    patches = matched_claims.any? ? propose_patches(matched_claims, search_results) : []
    timing[:propose_patches_ms] = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t3) * 1000).round
    log "[SourceAuditService].audit - #{patches.size} patches proposed"

    # Step 4: Apply patches safely
    t4 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    patch_result = SafeTextPatcher.apply_patches(@body, patches)
    timing[:apply_patches_ms] = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t4) * 1000).round
    patched_body = patch_result[:patched_body]
    applied = patch_result[:applied_count]
    log "[SourceAuditService].audit - #{applied}/#{patches.size} patches applied"

    {
      patched_body: patched_body,
      audit: {
        claims_found: claims.size,
        claims_sourced: applied,
        claims_unverifiable: claims.size - matched_claims.size,
        searches_performed: [claims.size, config[:max_searches]].min,
        patches: patches.select { |p| p[:applied] }.map { |p| { claim: p[:claim], url: p[:url], source_title: p[:source_title], domain: p[:domain] } },
        warnings: (claims - matched_claims).map { |c| { claim: c[:factual_core], reason: "no_matching_source", priority: c[:priority] } },
        timing: timing
      }
    }
  rescue => e
    log "[SourceAuditService].audit - error: #{e.class}: #{e.message}"
    { patched_body: @body, audit: { error: e.message } }
  end

  private

  # Extract claims without searching (when Exa unavailable)
  def extract_claims_only
    claims = extract_claims
    {
      patched_body: @body,
      audit: {
        claims_found: claims.size,
        claims_sourced: 0,
        searches_performed: 0,
        patches: [],
        warnings: claims.map { |c| { claim: c[:factual_core], reason: "exa_unavailable", priority: c[:priority] } }
      }
    }
  rescue => e
    log "[SourceAuditService].extract_claims_only - error: #{e.class}: #{e.message}"
    skip_result("error")
  end

  def skip_result(reason)
    { patched_body: @body, audit: { claims_found: 0, claims_sourced: 0, searches_performed: 0, patches: [], warnings: [], skipped: reason } }
  end

  # Step 1: Use Haiku to find unsourced factual claims
  def extract_claims
    response = @llm.chat(
      messages: [{ role: :user, content: extraction_prompt }],
      tools: [extraction_tool],
      tool_choice: { type: "tool", name: "report_unsourced_claims" }
    )

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    (input[:claims] || []).map do |claim|
      {
        factual_core: claim["factual_core"].to_s,
        attribution: claim["attribution"].to_s,
        priority: claim["priority"].to_s,
        context_sentence: claim["context_sentence"].to_s
      }
    end.reject { |c| c[:factual_core].blank? }
  end

  # Step 2: Search Exa for each claim (parallel)
  def search_for_sources(claims)
    max = config[:max_searches]
    blocked = config[:blocked_domains] || []
    min_score = config[:min_relevance_score]

    # Sort by priority (high first), cap at max searches
    sorted = claims.sort_by { |c| c[:priority] == "high" ? 0 : 1 }.first(max)

    # Parallel search via Concurrent::Promises
    futures = sorted.map do |claim|
      query = claim[:attribution].present? ? "#{claim[:attribution]} #{claim[:factual_core]}" : claim[:factual_core]

      Concurrent::Promises.future do
        result = WebSearchService.search(query, num_results: 3, category: "news")
        best = result[:results]
          &.reject { |r| blocked.any? { |d| r[:url]&.include?(d) } }
          &.reject { |r| @existing_urls.include?(r[:url]) }
          &.reject { |r| AppConstants.advocacy_org_for_url(r[:url]) }
          &.select { |r| r[:score].to_f >= min_score }
          &.find { |r| verify_snippet_supports_claim(claim[:factual_core], r[:content]) }

        # Captain fallback when Exa finds no match (top-1 only — last-resort, not worth multi-result cost)
        if best.nil? && CaptainService.available?
          begin
            captain = CaptainService.search_all(query, limit_per_dataset: 1, caller_name: "source_audit", caller_context: @post_id ? "post_#{@post_id}" : nil)
            best = captain[:results]&.first&.then { |r|
              { title: r[:title], url: r[:url], content: r[:snippet], published_date: r[:date], score: 0.0 }
            }
            best = nil unless best.nil? || verify_snippet_supports_claim(claim[:factual_core], best[:content])
          rescue CaptainService::Error
            # Silent — Exa already failed, Captain is best-effort
          end
        end

        [claim[:factual_core], best]
      rescue => e
        log "[SourceAuditService].search - error for '#{claim[:factual_core].truncate(50)}': #{e.message}"
        [claim[:factual_core], nil]
      end
    end

    # Collect results
    results = {}
    futures.each do |future|
      key, value = future.value(30) # 30s timeout per search
      results[key] = value
    end
    results
  end

  # Semantic verification: does the snippet actually support the claim?
  # Self-contained rescue — fails open (returns true) on any error.
  def verify_snippet_supports_claim(claim_text, snippet)
    return true if snippet.blank?

    response = @llm.chat(
      messages: [{ role: :user, content: "Does this snippet support this specific claim? Answer YES or NO only.\n\nClaim: #{claim_text}\n\nSnippet: #{snippet.to_s.truncate(500)}" }],
      max_tokens: 10
    )

    answer = response[:content].to_s.strip
    return true if answer.empty?

    verdict = answer.upcase.start_with?("YES")
    log "[SourceAuditService].verify - claim='#{claim_text.truncate(40)}' verdict=#{verdict ? 'PASS' : 'REJECT'}"
    verdict
  rescue => e
    log "[SourceAuditService].verify - error: #{e.class}: #{e.message}, failing open"
    true
  end

  # Step 3: Use Haiku to propose text patches
  def propose_patches(matched_claims, search_results)
    claim_sections = matched_claims.map.with_index(1) do |claim, i|
      result = search_results[claim[:factual_core]]
      <<~SECTION
        Claim #{i}:
        - Factual core: #{claim[:factual_core]}
        - Context sentence: #{claim[:context_sentence]}
        - Source found: #{result[:title]} (#{result[:url]})
      SECTION
    end

    response = @llm.chat(
      messages: [{ role: :user, content: patching_prompt(claim_sections.join("\n")) }],
      tools: [patching_tool],
      tool_choice: { type: "tool", name: "apply_patches" }
    )

    tool_use = response.dig(:tool_use)&.first
    return [] unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    (input[:patches] || []).map.with_index do |patch, i|
      result = search_results[matched_claims[i]&.dig(:factual_core)]
      {
        original_text: patch["original_text"].to_s,
        patched_text: patch["patched_text"].to_s,
        claim: matched_claims[i]&.dig(:factual_core) || "",
        url: result&.dig(:url) || "",
        source_title: result&.dig(:title) || "",
        domain: URI.parse(result&.dig(:url) || "").host.to_s,
        applied: false
      }
    end
  rescue => e
    log "[SourceAuditService].propose_patches - error: #{e.class}: #{e.message}"
    []
  end

  def extraction_prompt
    <<~PROMPT
      Scan the following blog post body for specific factual claims that lack inline markdown links.

      A "specific factual claim" is:
      - A number, statistic, or percentage (e.g., "12-1 vote", "$2.3 million", "47%")
      - A date or timeline (e.g., "passed in January 2026", "three years ago")
      - A named vote, resolution, or policy action (e.g., "SB 1234", "Proposition K")
      - An attributed statement (e.g., "According to the Chronicle", "the Mayor said")

      General opinions ("this policy is bad") do NOT count as factual claims.

      For each unsourced claim, extract:
      - factual_core: The specific verifiable fact (good search query)
      - attribution: Who or what is attributed (e.g., "SF Chronicle", "Mayor Breed"), empty if none
      - priority: "high" if it has attribution but no link, "normal" otherwise
      - context_sentence: The full sentence containing the claim

      POST BODY:
      #{@body}
    PROMPT
  end

  def extraction_tool
    {
      name: "report_unsourced_claims",
      description: "Report factual claims in the post body that lack inline markdown links",
      input_schema: {
        type: "object",
        properties: {
          claims: {
            type: "array",
            items: {
              type: "object",
              properties: {
                factual_core: { type: "string", description: "The specific verifiable fact" },
                attribution: { type: "string", description: "Who/what is attributed (empty if none)" },
                priority: { type: "string", enum: %w[high normal], description: "high if attributed but no link" },
                context_sentence: { type: "string", description: "Full sentence containing the claim" }
              },
              required: %w[factual_core priority context_sentence]
            }
          }
        },
        required: ["claims"]
      }
    }
  end

  def patching_prompt(claims_text)
    <<~PROMPT
      For each claim below, create a text patch that adds an inline markdown link.
      The original_text must be an EXACT substring from the post body (2-8 words, the specific factual phrase).
      The patched_text replaces it with a markdown link: [original phrase](url).

      Pick natural anchor text — the specific factual phrase, not generic words.

      #{claims_text}

      POST BODY (for reference — find exact substrings):
      #{@body}
    PROMPT
  end

  def patching_tool
    {
      name: "apply_patches",
      description: "Propose text patches to add inline source links to unsourced claims",
      input_schema: {
        type: "object",
        properties: {
          patches: {
            type: "array",
            items: {
              type: "object",
              properties: {
                original_text: { type: "string", description: "Exact substring from the post body (2-8 words)" },
                patched_text: { type: "string", description: "Replacement with markdown link" }
              },
              required: %w[original_text patched_text]
            }
          }
        },
        required: ["patches"]
      }
    }
  end

  def config
    @config ||= AppConstants.source_audit
  end
end
