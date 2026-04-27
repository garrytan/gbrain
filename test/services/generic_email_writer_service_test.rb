require "test_helper"

class GenericEmailWriterServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "static run (no ai block) skips the LLM and uses run.static_subject" do
    run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      static_subject: "User-Facing Subject",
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

    # Writer must not call the LLM. If this assertion fails, the static-run
    # short-circuit regressed and a static send would burn API cost.
    GenericEmailWriterService.any_instance.expects(:call_email_llm).never

    result = GenericEmailWriterService.new(user_email).generate!

    assert_equal "generated", result.status
    assert_equal "User-Facing Subject", result.generated_subject
    assert_not_equal "INTERNAL ADMIN LABEL", result.generated_subject,
      "Subject must come from static_subject, not run.name (admin-only label)"
    assert_equal "", result.generated_body
    assert_not_nil result.generated_at
  end

  test "static run with blank static_subject marks the email failed" do
    run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      # NOTE: no static_subject set
      email_type: "initial_invite",
      status: "pending",
      blocks: [
        { "id" => "t1", "type" => "text", "content" => "Thanks for your support." }
      ]
    )
    user_email = UserEmail.create!(
      user: @user,
      generic_email_run: run,
      email_type: "generic",
      status: "pending"
    )

    GenericEmailWriterService.any_instance.expects(:call_email_llm).never

    result = GenericEmailWriterService.new(user_email).generate!

    assert_equal "failed", result.status
    assert_match(/Static run requires a Subject/, result.error_message)
    assert_nil result.generated_subject,
      "Must NOT silently use run.name as a subject — that was the bug we fixed"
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

  test "LLM error with static_subject set falls back to that subject" do
    run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      static_subject: "Fallback Subject",
      email_type: "initial_invite",
      status: "pending",
      blocks: [
        { "id" => "a1", "type" => "ai", "instructions" => "Say hi", "target_length" => 60 }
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
      .returns({ "error" => "anthropic_timeout" })

    result = GenericEmailWriterService.new(user_email).generate!

    assert_equal "generated", result.status
    assert_equal "Fallback Subject", result.generated_subject
    assert_match(/anthropic_timeout/, result.error_message)
  end

  test "LLM error with no static_subject marks the email failed" do
    run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      # NOTE: no static_subject
      email_type: "initial_invite",
      status: "pending",
      blocks: [
        { "id" => "a1", "type" => "ai", "instructions" => "Say hi", "target_length" => 60 }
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
      .returns({ "error" => "anthropic_timeout" })

    result = GenericEmailWriterService.new(user_email).generate!

    assert_equal "failed", result.status
    assert_match(/no Subject fallback set/, result.error_message)
    assert_nil result.generated_subject,
      "Must NOT use run.name as fallback — admin-only label"
  end
end
