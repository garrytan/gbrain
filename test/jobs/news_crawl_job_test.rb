require "test_helper"

class NewsCrawlJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @pub = publications(:sf_standard)
    @pub.update!(scraper_type: "firecrawl")
  end

  test "uses low queue" do
    assert_equal "low", NewsCrawlJob.new.queue_name
  end

  test "scheduled mode enqueues PublicationSyncJob for each firecrawl publication" do
    assert_enqueued_with(job: PublicationSyncJob, args: [@pub.id]) do
      NewsCrawlJob.perform_now
    end
  end

  test "on-demand mode enqueues for specific publication" do
    assert_enqueued_with(job: PublicationSyncJob, args: [@pub.id]) do
      NewsCrawlJob.perform_now(@pub.id)
    end
  end

  test "skips non-firecrawl publications in scheduled mode" do
    Publication.active.update_all(scraper_type: "api")

    assert_no_enqueued_jobs(only: PublicationSyncJob) do
      NewsCrawlJob.perform_now
    end
  end

  test "early return when no publications found" do
    Publication.active.where(scraper_type: "firecrawl").update_all(active: false)

    assert_nothing_raised do
      NewsCrawlJob.perform_now
    end
  end

  test "sentry check-in only on scheduled mode" do
    Sentry.expects(:capture_check_in).with("news-crawl", :in_progress, anything).returns("check-123")
    Sentry.expects(:capture_check_in).with("news-crawl", :ok, has_entry(check_in_id: "check-123"))

    NewsCrawlJob.perform_now # nil publication_id = scheduled
  end

  test "no sentry check-in on on-demand mode" do
    # On-demand should not call capture_check_in at all for :in_progress
    Sentry.expects(:capture_check_in).with("news-crawl", :in_progress, anything).never

    NewsCrawlJob.perform_now(@pub.id)
  end

  test "sentry check-in error on exception" do
    Sentry.stubs(:capture_check_in).returns("check-err")
    Publication.stubs(:active).raises(StandardError, "DB down")

    assert_raises(StandardError) do
      NewsCrawlJob.perform_now
    end
  end
end
