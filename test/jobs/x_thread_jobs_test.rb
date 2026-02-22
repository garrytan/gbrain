require "test_helper"

class XThreadDesignJobTest < ActiveSupport::TestCase
  test "queues on high" do
    assert_equal "high", XThreadDesignJob.new.queue_name
  end

  test "delegates to XThreadDesignerService" do
    x_thread = x_threads(:draft_thread)

    XThreadDesignerService.any_instance.expects(:design!).once

    XThreadDesignJob.perform_now(x_thread.id)
  end

  test "passes direction to service" do
    x_thread = x_threads(:draft_thread)

    XThreadDesignerService.expects(:new).with(x_thread, direction: "Focus on housing").returns(
      stub(design!: x_thread)
    )

    XThreadDesignJob.perform_now(x_thread.id, direction: "Focus on housing")
  end
end

class XThreadPostJobTest < ActiveSupport::TestCase
  test "queues on high" do
    assert_equal "high", XThreadPostJob.new.queue_name
  end

  test "delegates to XThreadPostingService" do
    x_thread = x_threads(:draft_thread)

    XThreadPostingService.any_instance.expects(:post!).once

    XThreadPostJob.perform_now(x_thread.id)
  end
end

class ScheduledPostPublishJobTest < ActiveSupport::TestCase
  test "queues on low" do
    assert_equal "low", ScheduledPostPublishJob.new.queue_name
  end

  test "publishes posts with publish_at in the past" do
    post = posts(:draft_post)
    post.update_column(:publish_at, 1.minute.ago)

    Post.any_instance.expects(:publish!).once

    ScheduledPostPublishJob.perform_now
  end

  test "does nothing when no posts are ready" do
    # No posts have publish_at set
    Post.any_instance.expects(:publish!).never

    ScheduledPostPublishJob.perform_now
  end
end

class ScheduledThreadPostJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "queues on low" do
    assert_equal "low", ScheduledThreadPostJob.new.queue_name
  end

  test "enqueues XThreadPostJob for ready threads" do
    thread = x_threads(:scheduled_thread)
    thread.update_column(:scheduled_at, 1.minute.ago)

    assert_enqueued_with(job: XThreadPostJob, args: [thread.id]) do
      ScheduledThreadPostJob.perform_now
    end
  end

  test "does nothing when no threads are ready" do
    # scheduled_thread has future scheduled_at
    assert_no_enqueued_jobs(only: XThreadPostJob) do
      ScheduledThreadPostJob.perform_now
    end
  end
end
