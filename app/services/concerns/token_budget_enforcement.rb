# Shared token budget enforcement logic for PostPromptBuilder and PostResearchService.
#
# Include this module and implement:
#   - build_prompt_content: returns the full prompt string
#   - collect_linked_articles_for_budget: returns articles sorted by raw_content size (largest first)
#   - @bundle: the ContentBundle being processed
#   - @excluded_raw_content_ids: Set to track excluded source IDs
#
# Then call enforce_token_budget(prompt) to apply budget limits.
#
module TokenBudgetEnforcement
  extend ActiveSupport::Concern

  # Raised when prompt exceeds hard API limit and cannot be reduced
  class TokenBudgetExceededError < StandardError; end

  included do
    attr_reader :excluded_raw_content_ids
  end

  # Enforce token budget by iteratively removing raw_content from largest sources.
  # Two-phase approach:
  #   Phase 1: Remove raw_content from sources WITH summaries (prefer summarized fallback)
  #   Phase 2: Remove raw_content from ALL sources (even without summaries)
  #
  # Raises TokenBudgetExceededError if still over hard API limit after all attempts.
  #
  # @param prompt [String] The initial prompt to check
  # @param rebuild_method [Symbol] Method to call to rebuild the prompt (default: :build_prompt_content)
  # @return [String] The final prompt, possibly trimmed
  # @raise [TokenBudgetExceededError] if prompt exceeds hard API limit after enforcement
  def enforce_token_budget(prompt, rebuild_method: :build_prompt_content)
    return prompt unless TokenCounter.over_limit?(prompt)

    iterations = 0
    max_iterations = TokenCounter::MAX_ENFORCE_ITERATIONS
    service_name = self.class.name

    # Get all linked articles sorted by raw_content size (largest first)
    articles_by_size = collect_linked_articles_for_budget

    # Phase 1: Remove raw_content from sources WITH valid summaries
    articles_with_summaries = articles_by_size.select { |a| a.respond_to?(:has_valid_summary?) ? a.has_valid_summary? : a.generated_summary.present? }
    articles_with_summaries.each do |article|
      iterations += 1
      break if iterations > max_iterations
      break unless TokenCounter.over_limit?(prompt)

      next if @excluded_raw_content_ids.include?(article.id)

      @excluded_raw_content_ids.add(article.id)
      prompt = send(rebuild_method)

      token_count = TokenCounter.count(prompt)
      Rails.logger.info "[#{service_name}] Token budget Phase 1: excluded source #{article.id} (has summary), now #{token_count} tokens"
    end

    # Phase 2: If still over limit, remove raw_content from ALL sources (even without summaries)
    if TokenCounter.over_limit?(prompt)
      articles_without_summaries = articles_by_size.reject { |a| a.generated_summary.present? }
      articles_without_summaries.each do |article|
        iterations += 1
        break if iterations > max_iterations
        break unless TokenCounter.over_limit?(prompt)

        next if @excluded_raw_content_ids.include?(article.id)

        @excluded_raw_content_ids.add(article.id)
        prompt = send(rebuild_method)

        token_count = TokenCounter.count(prompt)
        Rails.logger.warn "[#{service_name}] Token budget Phase 2: excluded source #{article.id} (NO summary), now #{token_count} tokens"
      end
    end

    log_budget_result(prompt, iterations, service_name)

    # CRITICAL: If still over HARD API limit, we MUST fail - don't send to API
    if TokenCounter.over_hard_limit?(prompt)
      token_count = TokenCounter.count(prompt)
      error_msg = "Prompt exceeds hard API limit (#{token_count} > #{TokenCounter.hard_api_limit} tokens) after removing #{@excluded_raw_content_ids.size} sources"
      Rails.logger.error "[#{service_name}] #{error_msg}"

      if defined?(Sentry)
        Sentry.capture_message("#{service_name}: HARD LIMIT EXCEEDED", level: :error, extra: {
          bundle_id: @bundle.id,
          token_count: token_count,
          hard_limit: TokenCounter.hard_api_limit,
          sources_trimmed: @excluded_raw_content_ids.size,
          iterations: iterations
        })
      end

      raise TokenBudgetExceededError, error_msg
    end

    prompt
  end

  private

  def log_budget_result(prompt, iterations, service_name)
    token_count = TokenCounter.count(prompt)

    if TokenCounter.over_limit?(prompt) && !TokenCounter.over_hard_limit?(prompt)
      # Over soft limit but under hard limit - warn but continue
      Rails.logger.warn "[#{service_name}] Token budget over soft limit but under hard limit: #{token_count} tokens after #{@excluded_raw_content_ids.size} sources trimmed"
    elsif TokenCounter.over_limit?(prompt)
      # Still over hard limit - will be caught and raised above
      Rails.logger.error "[#{service_name}] Token budget CRITICAL: #{token_count} tokens after #{@excluded_raw_content_ids.size} sources trimmed"
    elsif @excluded_raw_content_ids.any?
      Rails.logger.info "[#{service_name}] Token budget enforced: #{token_count} tokens, #{@excluded_raw_content_ids.size} sources trimmed"
    end
  end
end
