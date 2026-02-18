require "test_helper"

class PublicationAnalyzeJobTest < ActiveSupport::TestCase
  setup do
    @pub = publications(:growsf_pub)
  end

  test "sets status to analyzing then idle on success" do
    FirecrawlService.stubs(:discover_urls).returns(["https://example.com/article1"])

    PublicationAnalyzeJob.perform_now(@pub.id)
    @pub.reload

    assert_equal "idle", @pub.status
    assert @pub.last_analyzed_at.present?
    assert @pub.crawl_notes.present?
    assert_equal 1, @pub.crawl_notes["total_discovered"]
  end

  test "sets status to failed on error" do
    FirecrawlService.stubs(:discover_urls).raises(StandardError.new("API error"))

    assert_raises(StandardError) do
      PublicationAnalyzeJob.perform_now(@pub.id)
    end

    @pub.reload
    assert_equal "failed", @pub.status
    assert_equal "API error", @pub.last_error
  end

  test "counts existing vs new urls" do
    urls = ["https://example.com/existing", "https://example.com/new"]
    FirecrawlService.stubs(:discover_urls).returns(urls)

    # Create one existing content source
    ContentSource.create!(
      source_url: "https://example.com/existing",
      source_type: "article",
      title: "Existing"
    )

    PublicationAnalyzeJob.perform_now(@pub.id)
    @pub.reload

    assert_equal 2, @pub.crawl_notes["total_discovered"]
    assert_equal 1, @pub.crawl_notes["existing_count"]
    assert_equal 1, @pub.crawl_notes["new_count"]
  end
end
