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
end
