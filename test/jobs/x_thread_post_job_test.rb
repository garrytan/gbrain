require "test_helper"

class XThreadPostJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @thread = x_threads(:scheduled_thread)
  end

  test "uses default queue" do
    assert_equal "default", XThreadPostJob.new.queue_name
  end

  test "calls XThreadPostingService#post!" do
    XThreadPostingService.any_instance.expects(:post!).once

    XThreadPostJob.perform_now(@thread.id)
  end

  test "retries on RecordNotFound (caught by retry_on StandardError)" do
    assert_enqueued_with(job: XThreadPostJob) do
      XThreadPostJob.perform_now(999_999)
    end
  end

  test "retries on StandardError up to 3 times" do
    XThreadPostingService.any_instance.stubs(:post!).raises(StandardError, "X API down")

    assert_enqueued_with(job: XThreadPostJob) do
      XThreadPostJob.perform_now(@thread.id)
    end
  end
end
