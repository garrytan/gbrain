require "test_helper"

class ScheduledThreadPostJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @scheduled_thread = x_threads(:scheduled_thread)
  end

  test "uses critical queue" do
    assert_equal "realtime", ScheduledThreadPostJob.new.queue_name
    assert_equal Priority::User::Waiting, ScheduledThreadPostJob.priority
  end

  test "enqueues XThreadPostJob for threads ready to post" do
    # Make the scheduled thread ready (scheduled_at in the past)
    @scheduled_thread.update!(scheduled_at: 1.minute.ago)

    assert_enqueued_with(job: XThreadPostJob, args: [@scheduled_thread.id]) do
      ScheduledThreadPostJob.perform_now
    end
  end

  test "does nothing when no threads are ready" do
    # scheduled_thread has scheduled_at in the future by default
    assert_no_enqueued_jobs(only: XThreadPostJob) do
      ScheduledThreadPostJob.perform_now
    end
  end

  test "continues processing when one thread enqueue fails" do
    @scheduled_thread.update!(scheduled_at: 1.minute.ago)

    # Create a second ready thread (use a post without existing non-failed threads)
    second_thread = XThread.create!(
      post: posts(:archived_post),
      created_by: users(:admin_user),
      status: "scheduled",
      scheduled_at: 1.minute.ago,
      generation_status: "generated",
      tweets: [{ "position" => 0, "text" => "Test", "media_content_media_ids" => [] }].to_json
    )

    # Make perform_later raise for the first call, succeed for the second
    call_count = 0
    XThreadPostJob.stubs(:perform_later).with do |_id|
      call_count += 1
      if call_count == 1
        raise StandardError, "Redis down"
      end
      true
    end

    Sentry.expects(:capture_exception).at_least_once

    assert_nothing_raised do
      ScheduledThreadPostJob.perform_now
    end
  ensure
    second_thread&.destroy
  end

  test "captures exception in Sentry on per-thread failure" do
    @scheduled_thread.update!(scheduled_at: 1.minute.ago)
    XThreadPostJob.stubs(:perform_later).raises(StandardError, "enqueue failed")

    Sentry.expects(:capture_exception).with(
      instance_of(StandardError),
      extra: { x_thread_id: @scheduled_thread.id }
    )

    assert_nothing_raised do
      ScheduledThreadPostJob.perform_now
    end
  end
end
