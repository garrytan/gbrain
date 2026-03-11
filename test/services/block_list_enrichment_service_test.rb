require "test_helper"

class BlockListEnrichmentServiceTest < ActiveSupport::TestCase
  setup do
    @account = blocked_accounts(:hydrated_account)
    # Reset target account
    @account.update_columns(enriched_at: nil, recent_tweets: nil, diarized_summary: nil)
    # Mark all OTHER hydrated accounts as already enriched so they don't interfere
    BlockedAccount.hydrated.where.not(id: @account.id).update_all(enriched_at: 1.day.ago)
  end

  test "enriches unenriched hydrated account" do
    stub_tweet_fetch
    stub_diarization("A political troll account.")

    service = BlockListEnrichmentService.new
    result = service.enrich_pending

    assert_equal 1, result[:enriched]
    assert_equal 0, result[:errors]

    @account.reload
    assert_not_nil @account.enriched_at
    assert_not_nil @account.recent_tweets
    assert_equal "A political troll account.", @account.diarized_summary
  end

  test "stores recent tweets with correct structure" do
    stub_tweet_fetch
    stub_diarization("Summary text.")

    BlockListEnrichmentService.new.enrich_pending

    @account.reload
    tweet = @account.recent_tweets.first
    assert_equal "This is a test tweet", tweet["text"]
    assert_equal 10, tweet["like_count"]
    assert_equal 5, tweet["retweet_count"]
  end

  test "skips already enriched accounts" do
    @account.update_columns(enriched_at: 1.day.ago)

    service = BlockListEnrichmentService.new
    result = service.enrich_pending

    assert_equal 0, result[:enriched]
    assert_equal 0, result[:total]
  end

  test "skips non-hydrated accounts" do
    # Mark all hydrated accounts as enriched so only non-hydrated remain
    BlockedAccount.hydrated.update_all(enriched_at: 1.day.ago)

    service = BlockListEnrichmentService.new
    result = service.enrich_pending

    assert_equal 0, result[:total]
  end

  test "handles suspended account gracefully" do
    XApiService.any_instance.stubs(:fetch_user_tweets)
      .raises(XApiService::ApiError.new("403 Forbidden - suspended"))

    service = BlockListEnrichmentService.new
    result = service.enrich_pending

    assert_equal 0, result[:enriched]
    assert_equal 1, result[:skipped]
  end

  test "handles empty tweets" do
    XApiService.any_instance.stubs(:fetch_user_tweets).returns([])
    stub_diarization(nil)

    service = BlockListEnrichmentService.new
    result = service.enrich_pending

    assert_equal 1, result[:enriched]
    @account.reload
    assert_equal [], @account.recent_tweets
  end

  private

  def stub_tweet_fetch
    XApiService.any_instance.stubs(:fetch_user_tweets).returns([
      {
        "text" => "This is a test tweet",
        "created_at" => "2026-03-01T12:00:00Z",
        "public_metrics" => { "like_count" => 10, "retweet_count" => 5 }
      }
    ])
  end

  def stub_diarization(summary)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: summary,
      tool_use: nil,
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 100, output_tokens: 50 }
    })
  end
end
