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

  included do
    attr_reader :excluded_raw_content_ids
  end

  # Enforce token budget by iteratively removing raw_content from largest sources.
  # Only removes raw_content from sources that have a summary to fall back to.
  # Returns the final prompt (possibly rebuilt multiple times).
  #
  # @param prompt [String] The initial prompt to check
  # @param rebuild_method [Symbol] Method to call to rebuild the prompt (default: :build_prompt_content)
  # @return [String] The final prompt, possibly trimmed
  def enforce_token_budget(prompt, rebuild_method: :build_prompt_content)
    return prompt unless TokenCounter.over_limit?(prompt)

    iterations = 0
    max_iterations = TokenCounter::MAX_ENFORCE_ITERATIONS
    service_name = self.class.name

    # Get all linked articles sorted by raw_content size (largest first)
    articles_by_size = collect_linked_articles_for_budget

    articles_by_size.each do |article|
      iterations += 1
      break if iterations > max_iterations

      # Skip if this source has no summary to fall back to
      next unless article.generated_summary.present?

      # Skip if already excluded
      next if @excluded_raw_content_ids.include?(article.id)

      # Exclude this source's raw_content and rebuild
      @excluded_raw_content_ids.add(article.id)
      prompt = send(rebuild_method)

      token_count = TokenCounter.count(prompt)
      Rails.logger.info "[#{service_name}] Token budget: excluded source #{article.id} (#{article.title&.truncate(40)}), now #{token_count} tokens"

      break unless TokenCounter.over_limit?(prompt)
    end

    log_budget_result(prompt, iterations, service_name)
    prompt
  end

  private

  def log_budget_result(prompt, iterations, service_name)
    if TokenCounter.over_limit?(prompt)
      token_count = TokenCounter.count(prompt)
      Rails.logger.warn "[#{service_name}] Token budget still over limit: #{token_count} tokens after #{@excluded_raw_content_ids.size} sources trimmed"

      if defined?(Sentry)
        Sentry.capture_message("#{service_name}: prompt still over token limit", extra: {
          bundle_id: @bundle.id,
          token_count: token_count,
          limit: TokenCounter.max_prompt_tokens,
          sources_trimmed: @excluded_raw_content_ids.size,
          iterations: iterations
        })
      end
    elsif @excluded_raw_content_ids.any?
      Rails.logger.info "[#{service_name}] Token budget enforced: #{TokenCounter.count(prompt)} tokens, #{@excluded_raw_content_ids.size} sources trimmed"
    end
  end
end
