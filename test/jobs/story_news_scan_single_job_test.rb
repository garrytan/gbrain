require "test_helper"

class StoryNewsScanSingleJobTest < ActiveSupport::TestCase
  setup do
    @story = Story.create!(title: "SF Mayor Race", status: "published")
    @scan = NewsScan.create!(story: @story)
  end

  test "uses default queue" do
    assert_equal "default", StoryNewsScanSingleJob.new.queue_name
  end

  test "calls NewsScanService.run_for_story!" do
    NewsScanService.any_instance.expects(:run_for_story!).with(@story, scan: @scan).once

    StoryNewsScanSingleJob.perform_now(@scan.id, @story.id)
  end

  test "marks scan as failed on service error and re-raises" do
    NewsScanService.any_instance.stubs(:run_for_story!).raises(StandardError, "Exa API timeout")

    assert_raises(StandardError, "Exa API timeout") do
      StoryNewsScanSingleJob.perform_now(@scan.id, @story.id)
    end

    @scan.reload
    assert_equal "failed", @scan.status
  end

  test "does not override scan status if already failed" do
    @scan.update!(status: "failed", error_message: "original error", started_at: 1.minute.ago)
    NewsScanService.any_instance.stubs(:run_for_story!).raises(StandardError, "second error")

    assert_raises(StandardError) do
      StoryNewsScanSingleJob.perform_now(@scan.id, @story.id)
    end

    @scan.reload
    assert_equal "original error", @scan.error_message
  end
end
