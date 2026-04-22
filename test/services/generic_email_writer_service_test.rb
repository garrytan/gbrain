require "test_helper"

class GenericEmailWriterServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "static run (no ai block) skips the LLM entirely" do
    run = GenericEmailRun.create!(
      name: "Static Send",
      email_type: "initial_invite",
      status: "pending",
      blocks: [
        { "id" => "t1", "type" => "text", "content" => "Thanks for your support." },
        { "id" => "s1", "type" => "text", "content" => "— Garry", "style" => "signature" }
      ]
    )
    user_email = UserEmail.create!(
      user: @user,
      generic_email_run: run,
      email_type: "generic",
      status: "pending"
    )

    # Writer must not call the LLM. If this assertion fails, it means the
    # static-run short-circuit regressed and a static send would burn API cost.
    GenericEmailWriterService.any_instance.expects(:call_email_llm).never

    result = GenericEmailWriterService.new(user_email).generate!

    assert_equal "generated", result.status
    assert_equal "Static Send", result.generated_subject
    assert_equal "", result.generated_body
    assert_not_nil result.generated_at
  end

  test "run with ai block still calls the LLM via the normal path" do
    run = GenericEmailRun.create!(
      name: "AI Send",
      email_type: "initial_invite",
      status: "pending",
      blocks: [
        { "id" => "a1", "type" => "ai", "instructions" => "Say hi", "target_length" => 60 },
        { "id" => "s1", "type" => "text", "content" => "— Garry", "style" => "signature" }
      ]
    )
    user_email = UserEmail.create!(
      user: @user,
      generic_email_run: run,
      email_type: "generic",
      status: "pending"
    )

    GenericEmailWriterService.any_instance
      .expects(:call_email_llm)
      .returns({
        "subject" => "Subject Line",
        "body"    => "Personalized body.",
        "personal_references" => {}
      })

    result = GenericEmailWriterService.new(user_email).generate!
    assert_equal "generated", result.status
    assert_equal "Subject Line", result.generated_subject
    assert_equal "Personalized body.", result.generated_body
  end
end
