# frozen_string_literal: true

require "test_helper"

class PostSourceSearchJobTest < ActiveSupport::TestCase
  setup do
    @post = Post.create!(
      title: "Test Post for Source Search",
      status: "draft",
      visibility: "public",
      author: users(:admin_user)
    )
    @search_id = SecureRandom.uuid
    @cache_key = PostSourceSearchJob.cache_key(@post.id, @search_id)

    # Test env uses :null_store — swap to memory store so we can verify cache writes
    @original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
  end

  teardown do
    Rails.cache = @original_cache
  end

  test "perform writes complete result to cache" do
    result = { clusters: [{ "headline" => "Test" }], query: "test", article_count: 5, source_counts: { perplexity: 3, exa: 1, captain: 1 } }
    PostSourceFinderService.any_instance.stubs(:search_progressive!).returns(result)

    PostSourceSearchJob.perform_now(@post.id, "test query", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "complete", cached[:status]
    assert_equal result, cached[:result]
  end

  test "perform uses correct cache key with post_id and search_id" do
    expected_key = "post_source_search:#{@post.id}:#{@search_id}"
    assert_equal expected_key, PostSourceSearchJob.cache_key(@post.id, @search_id)

    PostSourceFinderService.any_instance.stubs(:search_progressive!).returns({ clusters: [], query: "q", article_count: 0, source_counts: {} })
    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    assert_not_nil Rails.cache.read(expected_key)
  end

  test "perform writes searching status before calling service" do
    statuses_seen = []

    PostSourceFinderService.any_instance.stubs(:search_progressive!).with { |query:|
      statuses_seen << Rails.cache.read(@cache_key)&.dig(:status)
      true
    }.returns({ clusters: [], query: "q", article_count: 0, source_counts: {} })

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    assert_equal ["searching"], statuses_seen
  end

  test "perform rescues PerplexityService::Error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(PerplexityService::Error.new("Perplexity API down"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "PerplexityService::Error"
    assert_includes cached[:error], "Perplexity API down"
  end

  test "perform rescues PerplexityService::RateLimitError and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(PerplexityService::RateLimitError.new("rate limited"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "RateLimitError"
  end

  test "perform rescues WebSearchService::Error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(WebSearchService::Error.new("Exa down"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "WebSearchService::Error"
  end

  test "perform rescues GroqClusterService::Error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(GroqClusterService::Error.new("Groq down"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "GroqClusterService::Error"
  end

  test "perform rescues Anthropic API error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(
      Anthropic::Errors::APIError.new(url: "https://api.anthropic.com/v1/messages", message: "overloaded", status: 529, body: nil)
    )

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "Anthropic"
  end

  test "perform logs backtrace on error" do
    PostSourceFinderService.any_instance.stubs(:search_progressive!).raises(PerplexityService::Error.new("boom"))

    Rails.logger.expects(:error).at_least(2)

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)
  end

  test "runs on high queue" do
    assert_equal "high", PostSourceSearchJob.new.queue_name
  end

  test "perform passes query parameter to PostSourceFinderService" do
    PostSourceFinderService.any_instance.expects(:search_progressive!).with(query: "housing reform SF").returns(
      { clusters: [], query: "housing reform SF", article_count: 0, source_counts: {} }
    )

    PostSourceSearchJob.perform_now(@post.id, "housing reform SF", @search_id)
  end
end
