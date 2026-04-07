require "test_helper"

class StoryNewsScanJobTest < ActiveSupport::TestCase
  setup do
    @story1 = Story.create!(title: "Story 1", status: "published", latest_post_at: 1.day.ago)
    @story2 = Story.create!(title: "Story 2", status: "on_deck", latest_post_at: 2.days.ago)
  end

  test "uses default queue" do
    assert_equal "default", StoryNewsScanJob.new.queue_name
  end

  test "scans active stories" do
    scanned = []
    NewsScanService.any_instance.stubs(:run_for_story!).with { |story| scanned << story; true }

    StoryNewsScanJob.new.perform_cron

    assert_includes scanned, @story1
    assert_includes scanned, @story2
  end

  test "continues when one story fails" do
    scanned = []
    NewsScanService.any_instance.stubs(:run_for_story!).with do |story|
      raise StandardError, "Exa fail" if story == @story1
      scanned << story
      true
    end

    # Should not raise — per-story errors are rescued
    StoryNewsScanJob.new.perform_cron

    # Other stories still scanned despite @story1 failure
    assert_not_includes scanned, @story1
  end

  test "does nothing when no active stories" do
    Story.where(status: %w[published on_deck]).destroy_all
    NewsScanService.any_instance.expects(:run_for_story!).never

    StoryNewsScanJob.new.perform_cron
  end

  test "limits to 5 stories" do
    # Create enough to exceed 5 total (fixtures + setup + extras)
    10.times { |i| Story.create!(title: "Extra #{i}", status: "published", latest_post_at: (10 + i).days.ago) }

    call_count = 0
    NewsScanService.any_instance.stubs(:run_for_story!).with { call_count += 1; true }

    StoryNewsScanJob.new.perform_cron
    assert_equal 5, call_count
  end

  test "skips archived and draft stories" do
    archived = Story.create!(title: "Archived Test", status: "archived", latest_post_at: 1.hour.ago)
    draft = Story.create!(title: "Draft Test", status: "draft", latest_post_at: 1.hour.ago)

    scanned = []
    NewsScanService.any_instance.stubs(:run_for_story!).with { |story| scanned << story; true }

    StoryNewsScanJob.new.perform_cron

    assert_not_includes scanned, archived
    assert_not_includes scanned, draft
  end
end
