require "test_helper"

class XThreadDesignJobTest < ActiveSupport::TestCase
  test "queues on high_memory" do
    assert_equal "high_memory", XThreadDesignJob.new.queue_name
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

# XThreadPostJobTest, ScheduledPostPublishJobTest, and ScheduledThreadPostJobTest
# moved to dedicated test files with comprehensive coverage:
#   test/jobs/x_thread_post_job_test.rb
#   test/jobs/scheduled_post_publish_job_test.rb
#   test/jobs/scheduled_thread_post_job_test.rb
