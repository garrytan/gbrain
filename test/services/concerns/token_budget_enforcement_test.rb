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
    TokenCounter.unstub(:over_limit?)
    TokenCounter.unstub(:over_hard_limit?)
    TokenCounter.unstub(:count)
  end

  test "returns prompt unchanged when under limit" do
    service = TestService.new(bundle: @bundle)
    prompt = "Short prompt"

    # Not over any limit
    TokenCounter.stubs(:over_limit?).returns(false)
    TokenCounter.stubs(:over_hard_limit?).returns(false)

    result = service.enforce_token_budget(prompt)

    assert_equal prompt, result
    assert_equal 0, service.excluded_raw_content_ids.size
  end

  test "excludes articles when over limit" do
    article = OpenStruct.new(
      id: 1,
      raw_content: "content " * 1000,
      generated_summary: "summary",
      has_valid_summary?: true
    )

    service = TestService.new(bundle: @bundle, articles: [article])
    initial_prompt = service.build_prompt_content

    # Always over soft limit, never over hard limit
    TokenCounter.stubs(:over_limit?).returns(true)
    TokenCounter.stubs(:over_hard_limit?).returns(false)
    TokenCounter.stubs(:count).returns(100)

    service.enforce_token_budget(initial_prompt)

    # Article should be excluded
    assert_includes service.excluded_raw_content_ids, 1
  end

  test "respects max iterations limit" do
    articles = (1..20).map do |i|
      OpenStruct.new(id: i, raw_content: "content #{i}", generated_summary: "s#{i}", has_valid_summary?: true)
    end

    service = TestService.new(bundle: @bundle, articles: articles)

    # Always over soft limit, never over hard limit
    TokenCounter.stubs(:over_limit?).returns(true)
    TokenCounter.stubs(:over_hard_limit?).returns(false)
    TokenCounter.stubs(:count).returns(200_000)

    initial_prompt = service.build_prompt_content
    service.enforce_token_budget(initial_prompt)

    # Should stop after MAX_ENFORCE_ITERATIONS (50)
    assert service.excluded_raw_content_ids.size <= TokenCounter::MAX_ENFORCE_ITERATIONS
    assert_equal 50, TokenCounter::MAX_ENFORCE_ITERATIONS
  end

  test "iterates through all articles when count exceeds old limit of 10" do
    articles = (1..15).map do |i|
      OpenStruct.new(id: i, raw_content: "content #{i} " * 500, generated_summary: "s#{i}", has_valid_summary?: true)
    end

    service = TestService.new(bundle: @bundle, articles: articles)

    # Always over soft limit, never over hard limit
    TokenCounter.stubs(:over_limit?).returns(true)
    TokenCounter.stubs(:over_hard_limit?).returns(false)
    TokenCounter.stubs(:count).returns(200_000)

    initial_prompt = service.build_prompt_content
    service.enforce_token_budget(initial_prompt)

    # All 15 articles should be excluded (regression: old limit of 10 would stop early)
    assert_equal 15, service.excluded_raw_content_ids.size,
      "Should iterate past old limit of 10 and exclude all 15 articles"
  end

  test "raises TokenBudgetExceededError when over hard limit" do
    article = OpenStruct.new(id: 1, raw_content: "x" * 1000, generated_summary: "s", has_valid_summary?: true)
    service = TestService.new(bundle: @bundle, articles: [article])

    # Always over both limits
    TokenCounter.stubs(:over_limit?).returns(true)
    TokenCounter.stubs(:over_hard_limit?).returns(true)
    TokenCounter.stubs(:count).returns(250_000)
    TokenCounter.stubs(:hard_api_limit).returns(190_000)

    assert_raises TokenBudgetEnforcement::TokenBudgetExceededError do
      service.enforce_token_budget("huge prompt")
    end
  end
end
