require "test_helper"

class GenerateResponseJobTest < ActiveSupport::TestCase
  setup do
    @reply = user_replies(:pending_reply)
  end

  test "uses low queue" do
    assert_equal "low", GenerateResponseJob.new.queue_name
  end

  test "calls ResponseGenerationService.generate!" do
    ResponseGenerationService.any_instance.expects(:generate!).once

    GenerateResponseJob.perform_now(@reply.id)
  end

  test "handles RecordNotFound gracefully" do
    ResponseGenerationService.any_instance.expects(:generate!).never

    assert_nothing_raised do
      GenerateResponseJob.perform_now(999_999)
    end
  end
end
