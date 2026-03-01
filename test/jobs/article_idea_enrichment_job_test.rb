require "test_helper"

class ArticleIdeaEnrichmentJobTest < ActiveSupport::TestCase
  setup do
    @idea = article_ideas(:enriching_idea)
  end

  # ─── Happy path ─────────────────────────────────────────────

  test "enriches idea and sets status to enriched" do
    result = { clusters: [{ headline: "BART Extension" }], query: "BART San Jose", article_count: 3 }
    PostSourceFinderService.stubs(:search_and_cluster).returns(result)

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "enriched", @idea.status
    assert_equal result.deep_stringify_keys, @idea.enrichment_data
  end

  test "calls PostSourceFinderService.search_and_cluster with idea body" do
    PostSourceFinderService.expects(:search_and_cluster).with(query: @idea.body).returns(
      { clusters: [], query: @idea.body, article_count: 0 }
    )

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)
  end

  # ─── Queue ──────────────────────────────────────────────────

  test "runs on default queue" do
    assert_equal "default", ArticleIdeaEnrichmentJob.new.queue_name
  end

  # ─── Race condition guard ───────────────────────────────────

  test "skips if status is no longer enriching (admin skipped it)" do
    @idea.update!(status: "skipped")
    PostSourceFinderService.expects(:search_and_cluster).never

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "skipped", @idea.status
  end

  test "skips if status is pending (not yet in enriching)" do
    idea = article_ideas(:pending_idea)
    PostSourceFinderService.expects(:search_and_cluster).never

    ArticleIdeaEnrichmentJob.perform_now(idea.id)

    idea.reload
    assert_equal "pending", idea.status
  end

  test "skips if status is already enriched" do
    idea = article_ideas(:enriched_idea)
    PostSourceFinderService.expects(:search_and_cluster).never

    ArticleIdeaEnrichmentJob.perform_now(idea.id)

    idea.reload
    assert_equal "enriched", idea.status
  end

  # ─── Failure handling ───────────────────────────────────────

  test "sets status to failed on ExaService::Error" do
    PostSourceFinderService.stubs(:search_and_cluster).raises(ExaService::Error.new("Exa down"))

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "failed", @idea.status
  end

  test "sets status to failed on ExaService::RateLimitError" do
    PostSourceFinderService.stubs(:search_and_cluster).raises(ExaService::RateLimitError.new("rate limited"))

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "failed", @idea.status
  end

  test "sets status to failed on ExaService::ApiKeyMissingError" do
    PostSourceFinderService.stubs(:search_and_cluster).raises(ExaService::ApiKeyMissingError.new("no key"))

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "failed", @idea.status
  end

  test "sets status to failed on Anthropic API error" do
    PostSourceFinderService.stubs(:search_and_cluster).raises(
      Anthropic::Errors::APIError.new(url: "https://api.anthropic.com/v1/messages", message: "overloaded", status: 529, body: nil)
    )

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    assert_equal "failed", @idea.status
  end

  test "reports error to Sentry on failure" do
    error = ExaService::Error.new("Exa down")
    PostSourceFinderService.stubs(:search_and_cluster).raises(error)

    Sentry.expects(:capture_exception).with(error, extra: { article_idea_id: @idea.id })

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)
  end

  test "does not set failed status if idea is no longer enriching when error occurs" do
    # Simulate: idea was skipped WHILE enrichment was running, then error occurs
    PostSourceFinderService.stubs(:search_and_cluster).raises(ExaService::Error.new("boom")).then.returns({})

    # The idea gets skipped between the find and the error
    @idea.update!(status: "skipped")

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)

    @idea.reload
    # Should remain skipped, not overwritten to failed
    assert_equal "skipped", @idea.status
  end

  test "logs error on failure" do
    PostSourceFinderService.stubs(:search_and_cluster).raises(ExaService::Error.new("boom"))

    Rails.logger.expects(:error).at_least(2)

    ArticleIdeaEnrichmentJob.perform_now(@idea.id)
  end
end
