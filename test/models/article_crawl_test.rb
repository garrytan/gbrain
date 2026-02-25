require "test_helper"

class ArticleCrawlTest < ActiveSupport::TestCase
  setup do
    publication = publications(:sf_standard)
    @run = CrawlRun.create!(publication: publication, status: :crawling, total_articles: 1, processed_articles: 0, successful_articles: 0, failed_articles: 0, skipped_articles: 0)
    @crawl = ArticleCrawl.create!(crawl_run: @run, url: "https://example.com/article-#{SecureRandom.hex(4)}", status: :pending)
  end

  test "default status is pending" do
    assert @crawl.pending?
  end

  test "enum statuses" do
    assert_equal %w[pending fetching parsing embedding completed failed skipped], ArticleCrawl.statuses.keys
  end

  test "update_status! sets started_at on fetching" do
    ArticleCrawl.any_instance.stubs(:broadcast_update)
    assert_nil @crawl.started_at

    @crawl.update_status!(:fetching)
    @crawl.reload

    assert @crawl.fetching?
    assert_not_nil @crawl.started_at
  end

  test "update_status! does not overwrite started_at on subsequent calls" do
    ArticleCrawl.any_instance.stubs(:broadcast_update)
    @crawl.update_status!(:fetching)
    original_started_at = @crawl.reload.started_at

    @crawl.update_status!(:parsing)
    assert_equal original_started_at, @crawl.reload.started_at
  end

  test "update_status! sets completed_at on terminal statuses" do
    ArticleCrawl.any_instance.stubs(:broadcast_update)

    [:completed, :failed, :skipped].each do |terminal_status|
      crawl = ArticleCrawl.create!(crawl_run: @run, url: "https://example.com/#{terminal_status}-#{SecureRandom.hex(4)}", status: :pending, started_at: 1.minute.ago)
      crawl.update_status!(terminal_status)
      crawl.reload
      assert_not_nil crawl.completed_at, "Expected completed_at for #{terminal_status}"
    end
  end

  test "update_status! stores error message" do
    ArticleCrawl.any_instance.stubs(:broadcast_update)
    @crawl.update_status!(:failed, error: "HTTP 403 Forbidden")
    @crawl.reload
    assert_equal "HTTP 403 Forbidden", @crawl.error_message
  end

  test "duration returns nil when not started" do
    assert_nil @crawl.duration
  end

  test "duration calculates from started_at to completed_at" do
    @crawl.update!(started_at: 5.minutes.ago, completed_at: 2.minutes.ago)
    assert_in_delta 180, @crawl.duration, 1
  end

  test "duration uses Time.current when still processing" do
    @crawl.update!(started_at: 1.minute.ago)
    assert_in_delta 60, @crawl.duration, 1
  end

  test "recent scope orders by created_at desc" do
    newer = ArticleCrawl.create!(crawl_run: @run, url: "https://example.com/newer-#{SecureRandom.hex(4)}", status: :pending)
    recent = ArticleCrawl.recent
    assert_equal newer.id, recent.first.id
  end
end
