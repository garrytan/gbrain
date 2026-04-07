require "test_helper"

class NewsScanChannelJobTest < ActiveSupport::TestCase
  setup do
    @channel = channels(:housing)
    @scan = NewsScan.create!(status: "pending", channel: @channel)
  end

  test "uses default queue" do
    assert_equal "default", NewsScanChannelJob.new.queue_name
  end

  test "calls NewsScanService.run_for_channel!" do
    NewsScanService.any_instance.expects(:run_for_channel!).with(@channel, scan: @scan).once

    NewsScanChannelJob.perform_now(@scan.id, @channel.id)
  end

  test "marks scan as failed on service error and re-raises" do
    NewsScanService.any_instance.stubs(:run_for_channel!).raises(StandardError, "Exa API timeout")

    assert_raises(StandardError, "Exa API timeout") do
      NewsScanChannelJob.perform_now(@scan.id, @channel.id)
    end

    @scan.reload
    assert_equal "failed", @scan.status
  end

  test "does not override scan status if already failed" do
    @scan.update!(status: "failed", error_message: "original error", started_at: 1.minute.ago)
    NewsScanService.any_instance.stubs(:run_for_channel!).raises(StandardError, "second error")

    assert_raises(StandardError) do
      NewsScanChannelJob.perform_now(@scan.id, @channel.id)
    end

    @scan.reload
    assert_equal "original error", @scan.error_message
  end

  test "raises when scan not found" do
    assert_raises(ActiveRecord::RecordNotFound) do
      NewsScanChannelJob.perform_now(999_999, @channel.id)
    end
  end

  test "raises when channel not found" do
    assert_raises(ActiveRecord::RecordNotFound) do
      NewsScanChannelJob.perform_now(@scan.id, 999_999)
    end
  end
end
