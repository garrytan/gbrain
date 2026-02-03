# frozen_string_literal: true

require "test_helper"
require "ostruct"

class TokenBudgetEnforcementTest < ActiveSupport::TestCase
  # Test class that includes the concern
  class TestService
    include TokenBudgetEnforcement

    attr_accessor :bundle, :articles, :rebuild_count

    def initialize(bundle:, articles: [])
      @bundle = bundle
      @articles = articles
      @excluded_raw_content_ids = Set.new
      @rebuild_count = 0
    end

    def build_prompt_content
      @rebuild_count += 1
      # Simulate prompt that includes raw_content from non-excluded articles
      parts = ["Base prompt content"]
      @articles.each do |article|
        next if @excluded_raw_content_ids.include?(article.id)
        parts << article.raw_content if article.raw_content.present?
      end
      parts.join("\n")
    end

    def collect_linked_articles_for_budget
      @articles.sort_by { |a| -TokenCounter.count_cached(a.raw_content.to_s) }
    end
  end

  def setup
    @bundle = content_bundles(:thread_bundle)
    TokenCounter.clear_cache!
  end

  def teardown
    # Ensure stubs are cleaned up
    TokenCounter.unstub(:over_limit?) rescue nil
  end

  test "returns prompt unchanged when under limit" do
    service = TestService.new(bundle: @bundle)
    prompt = "Short prompt"

    result = service.enforce_token_budget(prompt)

    assert_equal prompt, result
    assert_equal 0, service.excluded_raw_content_ids.size
  end

  test "excludes articles when over limit" do
    # Create mock articles
    article = OpenStruct.new(
      id: 1,
      raw_content: "content " * 1000,
      generated_summary: "summary"
    )

    service = TestService.new(bundle: @bundle, articles: [article])

    # Build initial prompt
    initial_prompt = service.build_prompt_content

    # Simulate being over limit initially, then under after exclusion
    over_limit_count = 0
    TokenCounter.define_singleton_method(:over_limit_with_counter) do |text, limit: TokenCounter.max_prompt_tokens|
      over_limit_count += 1
      over_limit_count == 1  # Over limit on first call only
    end
    TokenCounter.singleton_class.alias_method :original_over_limit?, :over_limit?
    TokenCounter.singleton_class.alias_method :over_limit?, :over_limit_with_counter

    service.enforce_token_budget(initial_prompt)

    # Article should be excluded
    assert_includes service.excluded_raw_content_ids, 1

    # Restore
    TokenCounter.singleton_class.alias_method :over_limit?, :original_over_limit?
  end

  test "skips articles without generated_summary" do
    no_summary_article = OpenStruct.new(
      id: 1,
      raw_content: "content " * 10000,
      generated_summary: nil  # No summary to fall back to
    )
    with_summary_article = OpenStruct.new(
      id: 2,
      raw_content: "content " * 5000,
      generated_summary: "Has a summary"
    )

    service = TestService.new(bundle: @bundle, articles: [no_summary_article, with_summary_article])
    initial_prompt = service.build_prompt_content

    # Simulate being over limit initially, then under after one exclusion
    over_limit_count = 0
    TokenCounter.define_singleton_method(:over_limit_with_counter) do |text, limit: TokenCounter.max_prompt_tokens|
      over_limit_count += 1
      over_limit_count <= 2  # Over limit on first two calls
    end
    TokenCounter.singleton_class.alias_method :original_over_limit?, :over_limit?
    TokenCounter.singleton_class.alias_method :over_limit?, :over_limit_with_counter

    service.enforce_token_budget(initial_prompt)

    # Article 1 (no summary) should NOT be excluded - no fallback
    assert_not_includes service.excluded_raw_content_ids, 1
    # Article 2 (has summary) should be excluded
    assert_includes service.excluded_raw_content_ids, 2

    # Restore
    TokenCounter.singleton_class.alias_method :over_limit?, :original_over_limit?
  end

  test "respects max iterations limit" do
    # Create many articles
    articles = (1..20).map do |i|
      OpenStruct.new(
        id: i,
        raw_content: "content " * 100,
        generated_summary: "summary #{i}"
      )
    end

    service = TestService.new(bundle: @bundle, articles: articles)
    initial_prompt = service.build_prompt_content

    # Always over limit - forces max iterations
    TokenCounter.define_singleton_method(:over_limit_always) do |text, limit: TokenCounter.max_prompt_tokens|
      true
    end
    TokenCounter.singleton_class.alias_method :original_over_limit?, :over_limit?
    TokenCounter.singleton_class.alias_method :over_limit?, :over_limit_always

    service.enforce_token_budget(initial_prompt)

    # Should stop after MAX_ENFORCE_ITERATIONS
    assert service.excluded_raw_content_ids.size <= TokenCounter::MAX_ENFORCE_ITERATIONS

    # Restore
    TokenCounter.singleton_class.alias_method :over_limit?, :original_over_limit?
  end

  test "rebuilds prompt after each exclusion" do
    articles = [
      OpenStruct.new(id: 1, raw_content: "x" * 1000, generated_summary: "s1"),
      OpenStruct.new(id: 2, raw_content: "y" * 500, generated_summary: "s2")
    ]

    service = TestService.new(bundle: @bundle, articles: articles)
    initial_rebuild_count = service.rebuild_count
    initial_prompt = service.build_prompt_content

    # Over limit first time, then under
    over_limit_count = 0
    TokenCounter.define_singleton_method(:over_limit_once) do |text, limit: TokenCounter.max_prompt_tokens|
      over_limit_count += 1
      over_limit_count == 1
    end
    TokenCounter.singleton_class.alias_method :original_over_limit?, :over_limit?
    TokenCounter.singleton_class.alias_method :over_limit?, :over_limit_once

    service.enforce_token_budget(initial_prompt)

    # Should have rebuilt once (initial build + 1 rebuild during enforcement)
    assert service.rebuild_count >= 2

    # Restore
    TokenCounter.singleton_class.alias_method :over_limit?, :original_over_limit?
  end

  test "uses custom rebuild_method when specified" do
    service = TestService.new(bundle: @bundle)

    # Track if custom method was called
    custom_rebuild_called = false
    service.define_singleton_method(:custom_rebuild) do
      @custom_was_called = true
      "custom prompt"
    end
    service.instance_variable_set(:@custom_was_called, false)

    # Need at least one article for the loop to execute
    service.articles = [OpenStruct.new(id: 1, raw_content: "x", generated_summary: "s")]

    # Over limit first time, then under
    over_limit_count = 0
    TokenCounter.define_singleton_method(:over_limit_once) do |text, limit: TokenCounter.max_prompt_tokens|
      over_limit_count += 1
      over_limit_count == 1
    end
    TokenCounter.singleton_class.alias_method :original_over_limit?, :over_limit?
    TokenCounter.singleton_class.alias_method :over_limit?, :over_limit_once

    service.enforce_token_budget("initial", rebuild_method: :custom_rebuild)

    # The custom method should have been called during rebuild
    assert service.instance_variable_get(:@custom_was_called)

    # Restore
    TokenCounter.singleton_class.alias_method :over_limit?, :original_over_limit?
  end
end
