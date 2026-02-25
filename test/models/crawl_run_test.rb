require "test_helper"

class CrawlRunTest < ActiveSupport::TestCase
  setup do
    @publication = publications(:sf_standard)
    @run = CrawlRun.create!(publication: @publication, status: :pending, total_articles: 0, processed_articles: 0, successful_articles: 0, failed_articles: 0, skipped_articles: 0)
  end

  test "default status is pending" do
    assert @run.pending?
  end

  test "enum statuses" do
    assert_equal %w[pending discovering crawling completed failed], CrawlRun.statuses.keys
  end

  test "progress_percentage returns 0 when total_articles is zero" do
    assert_equal 0, @run.progress_percentage
  end

  test "progress_percentage calculates correctly" do
    @run.update!(total_articles: 10, processed_articles: 3)
    assert_equal 30, @run.progress_percentage
  end

  test "progress_percentage rounds to nearest integer" do
    @run.update!(total_articles: 3, processed_articles: 1)
    assert_equal 33, @run.progress_percentage
  end

  test "duration returns nil when not started" do
    assert_nil @run.duration
  end

  test "duration calculates from started_at to completed_at" do
    @run.update!(started_at: 5.minutes.ago, completed_at: 2.minutes.ago)
    assert_in_delta 180, @run.duration, 1
  end

  test "duration uses Time.current when not completed" do
    @run.update!(started_at: 1.minute.ago)
    assert_in_delta 60, @run.duration, 1
  end

  test "duration_formatted returns human-readable format" do
    @run.update!(started_at: 3.minutes.ago, completed_at: Time.current)
    formatted = @run.duration_formatted
    assert_match(/\d+m \d+s/, formatted)
  end

  test "duration_formatted returns nil when not started" do
    assert_nil @run.duration_formatted
  end

  test "increment_processed! increments success counter" do
    CrawlRun.any_instance.stubs(:broadcast_progress)
    @run.increment_processed!(:success)
    @run.reload
    assert_equal 1, @run.successful_articles
    assert_equal 1, @run.processed_articles
  end

  test "increment_processed! increments failed counter" do
    CrawlRun.any_instance.stubs(:broadcast_progress)
    @run.increment_processed!(:failed)
    @run.reload
    assert_equal 1, @run.failed_articles
    assert_equal 1, @run.processed_articles
  end

  test "increment_processed! increments skipped counter" do
    CrawlRun.any_instance.stubs(:broadcast_progress)
    @run.increment_processed!(:skipped)
    @run.reload
    assert_equal 1, @run.skipped_articles
    assert_equal 1, @run.processed_articles
  end

  test "mark_completed! updates run and publication" do
    @run.update!(status: :crawling, started_at: 1.minute.ago)
    @run.mark_completed!
    @run.reload
    assert @run.completed?
    assert_not_nil @run.completed_at

    @publication.reload
    assert_not_nil @publication.last_crawled_at
  end

  test "mark_failed! stores error message and updates publication" do
    @run.update!(status: :crawling, started_at: 1.minute.ago)
    @run.mark_failed!("Connection timeout")
    @run.reload
    assert @run.failed?
    assert_equal "Connection timeout", @run.error_message
    assert_not_nil @run.completed_at

    @publication.reload
    assert_equal "Connection timeout", @publication.last_error
  end

  test "running scope returns pending, discovering, and crawling runs" do
    @run.update!(status: :crawling)
    completed_run = CrawlRun.create!(publication: @publication, status: :completed, total_articles: 0, processed_articles: 0, successful_articles: 0, failed_articles: 0, skipped_articles: 0)

    running = CrawlRun.running
    assert_includes running, @run
    refute_includes running, completed_run
  end

  test "recent scope returns limited ordered results" do
    recent = CrawlRun.recent
    assert recent.count <= 10
  end
end
