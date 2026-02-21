require "test_helper"

class BulkJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "queue assignment is bulk" do
    assert_equal "bulk", BulkJob.new.queue_name
  end

  test "delegates to wrapped job class" do
    xpost = XPost.create!(
      tweet_id: "bulk_test_001",
      author_username: "garrytan",
      text: "Bulk test",
      tweeted_at: 1.hour.ago,
      conversation_id: "conv_bulk",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "bulk_test_001", "text" => "Bulk test" }
    )

    concurrency_key = "conv_bulk"
    ProcessJob.expects(:perform_now).with(xpost.id, concurrency_key).once

    BulkJob.perform_now("ProcessJob", xpost.id, concurrency_key)
  end

  test "passes all arguments through to wrapped job" do
    PostReingestJob.expects(:perform_now).with(42).once
    BulkJob.perform_now("PostReingestJob", 42)
  end

  test "raises NameError for invalid job class" do
    assert_raises(NameError) do
      BulkJob.perform_now("NonExistentJob", 1)
    end
  end

  test "concurrency key is fixed regardless of arguments" do
    # BulkJob uses a static string key "bulk_processing" shared across all bulk jobs
    job1 = BulkJob.new("ProcessJob", 1, "key_a")
    job2 = BulkJob.new("PostReingestJob", 99)

    assert job1.concurrency_limited?, "BulkJob should have concurrency limits"
    assert_equal job1.concurrency_key, job2.concurrency_key,
      "All BulkJobs should share the same concurrency key"
    assert_includes job1.concurrency_key, "bulk_processing"
  end

  # ─────────────────────────────────────────────────────────
  # UniqueEnqueue (dedup via around_enqueue)
  # ─────────────────────────────────────────────────────────

  test "perform_later enqueues when no duplicate exists" do
    # Stub SolidQueue query to say nothing exists
    mock_relation = mock("relation")
    mock_relation.stubs(:exists?).returns(false)
    SolidQueue::Job.stubs(:where).returns(mock_relation)
    mock_relation.stubs(:where).returns(mock_relation)

    assert_enqueued_with(job: BulkJob, args: [ "ArticleBiasAnalysisJob", 99999 ]) do
      BulkJob.perform_later("ArticleBiasAnalysisJob", 99999)
    end
  end

  test "perform_later skips when duplicate already queued" do
    # Stub SolidQueue query to say job already exists
    mock_relation = mock("relation")
    mock_relation.stubs(:exists?).returns(true)
    SolidQueue::Job.stubs(:where).returns(mock_relation)
    mock_relation.stubs(:where).returns(mock_relation)

    assert_no_enqueued_jobs(only: BulkJob) do
      BulkJob.perform_later("ArticleBiasAnalysisJob", 88888)
    end
  end

  test "perform_later falls through on StatementInvalid" do
    # Simulate queue DB not available (e.g. test env)
    SolidQueue::Job.stubs(:where).raises(ActiveRecord::StatementInvalid.new("table not found"))

    assert_enqueued_with(job: BulkJob, args: [ "ArticleBiasAnalysisJob", 77777 ]) do
      BulkJob.perform_later("ArticleBiasAnalysisJob", 77777)
    end
  end
end
