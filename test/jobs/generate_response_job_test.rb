require "test_helper"

class GenerateResponseJobTest < ActiveSupport::TestCase
  setup do
    @reply = user_replies(:pending_reply)
  end

  test "uses default queue" do
    assert_equal "default", GenerateResponseJob.new.queue_name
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

  test "skips when draft already exists" do
    # Create a response email (draft) for the reply
    # Use user_email_id as conversation_id to satisfy FK constraint
    parent_email = @reply.user_email
    UserEmail.create!(
      user: @reply.user,
      email_type: "response",
      status: "generated",
      generated_body: "Existing draft",
      in_response_to_reply: @reply,
      conversation_id: parent_email.id
    )

    ResponseGenerationService.any_instance.expects(:generate!).never

    GenerateResponseJob.perform_now(@reply.id)
  end
end
