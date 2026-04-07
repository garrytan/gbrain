require "test_helper"

class NewsCrawlJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @pub = publications(:sf_standard)
    @pub.update!(scraper_type: "firecrawl")
    CronLog.delete_all
  end

  test "uses default queue" do
    assert_equal "default", NewsCrawlJob.new.queue_name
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

  test "creates CronLog on scheduled mode" do
    NewsCrawlJob.perform_now # nil publication_id = scheduled

    assert_equal 1, CronLog.count
    log = CronLog.last
    assert_equal "news-crawl", log.task_key
    assert_equal "success", log.status
  end

  test "no CronLog on on-demand mode" do
    NewsCrawlJob.perform_now(@pub.id)

    assert_equal 0, CronLog.count
  end

  test "CronLog records error on exception in scheduled mode" do
    Publication.stubs(:active).raises(StandardError, "DB down")

    assert_raises(StandardError) do
      NewsCrawlJob.perform_now
    end

    assert_equal 1, CronLog.count
    assert_equal "error", CronLog.last.status
    assert_match(/DB down/, CronLog.last.error_message)
  end
end
