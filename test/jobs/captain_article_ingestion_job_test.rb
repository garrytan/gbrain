require "test_helper"

class CaptainArticleIngestionJobTest < ActiveSupport::TestCase
  setup do
    # Stub ContentIngestionService to avoid real embedding calls
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)
  end

  # B2: Creates new ContentSource and triggers ingestion
  test "B2: creates new ContentSource with content and ingests" do
    url = "https://www.washingtonpost.com/politics/new-article-#{SecureRandom.hex(4)}"

    assert_difference "ContentSource.count", 1 do
      CaptainArticleIngestionJob.perform_now(
        url: url,
        title: "Test Article",
        author: "Jane Reporter",
        content: "Full article content about housing policy.",
        metadata: { "fetched_via" => "captain", "captain_dataset" => "washpost" }
      )
    end

    source = ContentSource.find_by_url(url)
    assert_not_nil source
    assert_equal "Test Article", source.title
    assert_equal "Jane Reporter", source.author
    assert_equal "Full article content about housing policy.", source.raw_content
    assert source.clean_content.present?, "clean_content should be set"
    assert_equal "crawl_complete", source.crawl_status
    assert_equal "captain", source.metadata["fetched_via"]
    assert source.word_count.present?
  end

  # B3: Upgrades existing URL-only source with full content
  test "B3: upgrades existing URL-only source with content" do
    url = "https://www.nytimes.com/2026/02/15/upgrade-test-#{SecureRandom.hex(4)}"

    # Pre-create a URL-only record (as would exist from paywall_blocked fetch)
    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      title: "OG Title Only",
      crawl_status: :crawl_complete,
      metadata: { "paywall_blocked" => true }
    )

    assert_no_difference "ContentSource.count" do
      CaptainArticleIngestionJob.perform_now(
        url: url,
        title: "Full NYT Article",
        author: "John Doe",
        content: "Complete article text from Captain.",
        metadata: { "fetched_via" => "captain", "captain_dataset" => "nytimes" }
      )
    end

    source.reload
    assert_equal "Full NYT Article", source.title
    assert_equal "John Doe", source.author
    assert_equal "Complete article text from Captain.", source.raw_content
    assert_equal "crawl_complete", source.crawl_status
    assert_equal "captain", source.metadata["fetched_via"]
  end

  # B4: Idempotent — skips when source already has content
  test "B4: skips when source already has content" do
    url = "https://www.washingtonpost.com/politics/existing-#{SecureRandom.hex(4)}"

    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      title: "Existing Article",
      raw_content: "Already has content.",
      crawl_status: :crawl_complete
    )

    # ContentIngestionService should NOT be called since we skip early
    ContentIngestionService.any_instance.unstub(:ingest)
    ContentIngestionService.any_instance.expects(:ingest).never

    CaptainArticleIngestionJob.perform_now(
      url: url,
      title: "Duplicate Title",
      content: "Different content that should be ignored.",
      metadata: { "fetched_via" => "captain" }
    )

    source.reload
    assert_equal "Existing Article", source.title, "Title should not be overwritten"
    assert_equal "Already has content.", source.raw_content, "Content should not be overwritten"
  end

  # B6: Race condition — RecordNotUnique is silently rescued
  test "B6: handles RecordNotUnique from race condition" do
    url = "https://www.washingtonpost.com/politics/race-#{SecureRandom.hex(4)}"

    # Stub find_by_url to return nil (simulating race — another job just created it)
    ContentSource.stubs(:find_by_url).returns(nil)

    # Stub create! to raise RecordNotUnique (the other job won)
    ContentSource.stubs(:create!).raises(ActiveRecord::RecordNotUnique.new("duplicate key"))

    # Should not raise
    assert_nothing_raised do
      CaptainArticleIngestionJob.perform_now(
        url: url,
        title: "Race Condition Article",
        content: "Content from Captain.",
        metadata: { "fetched_via" => "captain" }
      )
    end
  end

  # Edge case: nil content should not create a source
  test "skips when content is nil" do
    url = "https://www.washingtonpost.com/politics/nil-content-#{SecureRandom.hex(4)}"

    assert_no_difference "ContentSource.count" do
      CaptainArticleIngestionJob.perform_now(
        url: url,
        title: "No Content Article",
        content: nil,
        metadata: { "fetched_via" => "captain" }
      )
    end
  end
end
