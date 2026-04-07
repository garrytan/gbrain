require "test_helper"

class StoryReingestJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "uses default queue" do
    assert_equal "default", StoryReingestJob.new.queue_name
  end

  test "enqueues regeneration for stories with missing commentary" do
    story = stories(:mahan_governor) # has mahan_published fixture with NULL commentary
    assert story.story_posts.where(commentary: [nil, ""]).exists?, "fixture should have a post without commentary"

    StoryClusteringService.any_instance.stubs(:compute!).returns(
      { created: 0, updated: 1, archived: 0, touched_story_ids: [story.id] }
    )

    assert_enqueued_with(job: StoryRegenerationJob, args: [story.id]) do
      StoryReingestJob.perform_now
    end
  end

  test "skips regeneration for stories with all commentary present" do
    story = stories(:wealth_tax) # has commentary on all story_posts
    assert_not story.story_posts.where(commentary: [nil, ""]).exists?, "fixture should have commentary on all posts"

    StoryClusteringService.any_instance.stubs(:compute!).returns(
      { created: 0, updated: 1, archived: 0, touched_story_ids: [story.id] }
    )

    assert_no_enqueued_jobs(only: StoryRegenerationJob) do
      StoryReingestJob.perform_now
    end
  end

  test "handles empty touched_story_ids" do
    StoryClusteringService.any_instance.stubs(:compute!).returns(
      { created: 0, updated: 0, archived: 0, touched_story_ids: [] }
    )

    assert_no_enqueued_jobs(only: StoryRegenerationJob) do
      StoryReingestJob.perform_now
    end
  end

  test "handles nil result from compute!" do
    StoryClusteringService.any_instance.stubs(:compute!).returns(nil)

    assert_no_enqueued_jobs(only: StoryRegenerationJob) do
      StoryReingestJob.perform_now
    end
  end
end
