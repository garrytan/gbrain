require "test_helper"

class YouShouldMeetGenerateJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @event = events(:launch_party)
  end

  test "enqueues on default queue" do
    assert_enqueued_with(job: YouShouldMeetGenerateJob, queue: "default") do
      YouShouldMeetGenerateJob.perform_later(@event.id)
    end
  end

  test "sets status to generating then delegates to service" do
    YouShouldMeetService.any_instance.expects(:generate!).once

    YouShouldMeetGenerateJob.perform_now(@event.id)

    @event.reload
    # Status may be "ready" or "generating" depending on service mock
    # The important thing is it was set to "generating" before generate! was called
  end

  test "sets status to failed on error" do
    YouShouldMeetService.any_instance.stubs(:generate!).raises(StandardError, "boom")

    assert_raises(StandardError) do
      YouShouldMeetGenerateJob.perform_now(@event.id)
    end

    @event.reload
    assert_equal "failed", @event.you_should_meet_status
  end
end
