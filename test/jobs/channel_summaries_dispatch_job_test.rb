require "test_helper"

class ChannelSummariesDispatchJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "uses default queue" do
    assert_equal "default", ChannelSummariesDispatchJob.new.queue_name
  end

  test "enqueues ChannelSummaryJob for channels with published posts" do
    channel = channels(:housing)
    assert channel.is_active?

    # Create a published post for this channel (don't rely on fixture state)
    Post.create!(
      title: "Housing Test #{SecureRandom.hex(4)}",
      status: "published",
      published_at: 1.hour.ago,
      author: users(:admin_user),
      channels: [channel]
    )

    assert_enqueued_with(job: ChannelSummaryJob, args: [channel.id]) do
      ChannelSummariesDispatchJob.new.perform_cron
    end
  end

  test "does not enqueue for channels without published posts" do
    # Create a channel with no posts (using valid channel_type from CHANNEL_TYPES)
    channel = Channel.create!(
      name: "Empty Channel #{SecureRandom.hex(4)}",
      display_name: "Empty Channel",
      is_active: true,
      channel_type: "issue"
    )

    # The empty channel should not get a summary job
    enqueued_args = []
    ChannelSummaryJob.stubs(:perform_later).with { |id| enqueued_args << id; true }

    ChannelSummariesDispatchJob.new.perform_cron

    refute_includes enqueued_args, channel.id
  ensure
    channel&.destroy
  end

  test "skips inactive channels" do
    channel = channels(:housing)
    channel.update!(is_active: false)

    enqueued_args = []
    ChannelSummaryJob.stubs(:perform_later).with { |id| enqueued_args << id; true }

    ChannelSummariesDispatchJob.new.perform_cron

    refute_includes enqueued_args, channel.id
  ensure
    channel.update!(is_active: true)
  end
end
