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

  # ─────────────────────────────────────────────────────────
  # T27: perform writes complete result to cache
  # ─────────────────────────────────────────────────────────
  test "perform writes complete result to cache" do
    result = { clusters: [{ headline: "Test" }], query: "test", article_count: 5 }
    PostSourceFinderService.any_instance.stubs(:search!).returns(result)

    PostSourceSearchJob.perform_now(@post.id, "test query", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "complete", cached[:status]
    assert_equal result, cached[:result]
  end

  # ─────────────────────────────────────────────────────────
  # T28: perform uses correct cache key
  # ─────────────────────────────────────────────────────────
  test "perform uses correct cache key with post_id and search_id" do
    expected_key = "post_source_search:#{@post.id}:#{@search_id}"
    assert_equal expected_key, PostSourceSearchJob.cache_key(@post.id, @search_id)

    PostSourceFinderService.any_instance.stubs(:search!).returns({ clusters: [], query: "q", article_count: 0 })
    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    assert_not_nil Rails.cache.read(expected_key)
  end

  # ─────────────────────────────────────────────────────────
  # T29: perform writes searching status before calling service
  # ─────────────────────────────────────────────────────────
  test "perform writes searching status before calling service" do
    statuses_seen = []

    PostSourceFinderService.any_instance.stubs(:search!).with { |query:|
      # Capture cache status at the moment the service is called
      statuses_seen << Rails.cache.read(@cache_key)&.dig(:status)
      true
    }.returns({ clusters: [], query: "q", article_count: 0 })

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    assert_equal ["searching"], statuses_seen
  end

  # ─────────────────────────────────────────────────────────
  # T30: perform rescues ExaService::Error and writes failed
  # ─────────────────────────────────────────────────────────
  test "perform rescues ExaService::Error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search!).raises(ExaService::Error.new("Exa API down"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "ExaService::Error"
    assert_includes cached[:error], "Exa API down"
  end

  # ─────────────────────────────────────────────────────────
  # T31: perform rescues Anthropic API error and writes failed
  # ─────────────────────────────────────────────────────────
  test "perform rescues Anthropic API error and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search!).raises(
      Anthropic::Errors::APIError.new(url: "https://api.anthropic.com/v1/messages", message: "overloaded", status: 529, body: nil)
    )

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "Anthropic"
  end

  # ─────────────────────────────────────────────────────────
  # T32: perform logs backtrace on error
  # ─────────────────────────────────────────────────────────
  test "perform logs backtrace on error" do
    PostSourceFinderService.any_instance.stubs(:search!).raises(ExaService::Error.new("boom"))

    Rails.logger.expects(:error).at_least(2)

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)
  end

  # ─────────────────────────────────────────────────────────
  # T33: perform sets cache TTL to 10 minutes
  # ─────────────────────────────────────────────────────────
  test "perform sets cache TTL to 10 minutes" do
    PostSourceFinderService.any_instance.stubs(:search!).returns({ clusters: [], query: "q", article_count: 0 })

    # Use expects on the memory store to verify TTL
    Rails.cache.expects(:write).with(
      @cache_key,
      has_entry(:status, "searching"),
      has_entries(expires_in: 10.minutes)
    ).once

    Rails.cache.expects(:write).with(
      @cache_key,
      has_entry(:status, "complete"),
      has_entries(expires_in: 10.minutes)
    ).once

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)
  end

  # ─────────────────────────────────────────────────────────
  # T34: runs on low queue
  # ─────────────────────────────────────────────────────────
  test "runs on high queue" do
    assert_equal "high", PostSourceSearchJob.new.queue_name
  end

  # ─────────────────────────────────────────────────────────
  # Extra: ExaService::RateLimitError also handled
  # ─────────────────────────────────────────────────────────
  test "perform rescues ExaService::RateLimitError and writes failed status" do
    PostSourceFinderService.any_instance.stubs(:search!).raises(ExaService::RateLimitError.new("rate limited"))

    PostSourceSearchJob.perform_now(@post.id, "q", @search_id)

    cached = Rails.cache.read(@cache_key)
    assert_equal "failed", cached[:status]
    assert_includes cached[:error], "RateLimitError"
  end

  # ─────────────────────────────────────────────────────────
  # Extra: passes query parameter to service
  # ─────────────────────────────────────────────────────────
  test "perform passes query parameter to PostSourceFinderService" do
    PostSourceFinderService.any_instance.expects(:search!).with(query: "housing reform SF").returns(
      { clusters: [], query: "housing reform SF", article_count: 0 }
    )

    PostSourceSearchJob.perform_now(@post.id, "housing reform SF", @search_id)
  end
end
