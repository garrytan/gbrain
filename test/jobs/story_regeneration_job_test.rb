require "test_helper"

class StoryRegenerationJobTest < ActiveSupport::TestCase
  setup do
    @story = stories(:wealth_tax)
  end

  test "uses default queue" do
    assert_equal "default", StoryRegenerationJob.new.queue_name
  end

  test "calls StoryRegenerationService.regenerate!" do
    StoryRegenerationService.any_instance.expects(:regenerate!).with(revision_instructions: nil).once

    StoryRegenerationJob.perform_now(@story.id)
  end

  test "passes revision_instructions to service" do
    StoryRegenerationService.any_instance.expects(:regenerate!).with(revision_instructions: "Focus on housing").once

    StoryRegenerationJob.perform_now(@story.id, revision_instructions: "Focus on housing")
  end

  test "handles RecordNotFound gracefully" do
    StoryRegenerationService.any_instance.expects(:regenerate!).never

    assert_nothing_raised do
      StoryRegenerationJob.perform_now(999_999)
    end
  end

  test "sets generation_status to failed on service error" do
    @story.update_columns(generation_status: "generating")
    StoryRegenerationService.any_instance.stubs(:regenerate!).raises(StandardError, "LLM error")

    assert_raises(StandardError) do
      StoryRegenerationJob.perform_now(@story.id)
    end

    @story.reload
    assert_equal "failed", @story.generation_status
  end

  test "re-raises after marking story as failed" do
    StoryRegenerationService.any_instance.stubs(:regenerate!).raises(RuntimeError, "boom")

    assert_raises(RuntimeError) do
      StoryRegenerationJob.perform_now(@story.id)
    end
  end
end
