require "test_helper"

class GenericEmailMailerTest < ActionMailer::TestCase
  setup do
    @user = users(:regular_user)
    @run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      static_subject: "User-Facing Subject",
      email_type: "initial_invite",
      status: "ready_for_review",
      audience_filter: {},
      blocks: [{ "id" => "t1", "type" => "text", "content" => "Hi there." }]
    )
  end

  test "uses user_email.subject when present" do
    user_email = build_user_email(generated_subject: "AI Subject", final_subject: nil)
    mail = GenericEmailMailer.ai_generic_email(user_email)
    assert_equal "AI Subject", mail.subject
  end

  test "falls back to run.static_subject when user_email subject is blank" do
    user_email = build_user_email(generated_subject: nil, final_subject: nil)
    mail = GenericEmailMailer.ai_generic_email(user_email)
    assert_equal "User-Facing Subject", mail.subject
  end

  test "NEVER falls back to run.name (admin-only label)" do
    @run.update!(static_subject: nil)
    user_email = build_user_email(generated_subject: nil, final_subject: nil)

    assert_raises(GenericEmailMailer::MissingSubjectError) do
      GenericEmailMailer.ai_generic_email(user_email).message
    end
  end

  test "raises MissingSubjectError when both user_email subject and static_subject are blank" do
    @run.update!(static_subject: nil)
    user_email = build_user_email(generated_subject: nil, final_subject: nil)

    error = assert_raises(GenericEmailMailer::MissingSubjectError) do
      GenericEmailMailer.ai_generic_email(user_email).message
    end
    assert_match(/no subject for user_email/, error.message)
  end

  private

  def build_user_email(generated_subject:, final_subject:)
    UserEmail.create!(
      user: @user,
      generic_email_run: @run,
      email_type: "generic",
      status: "approved",
      generated_subject: generated_subject,
      final_subject: final_subject,
      generated_body: "Body."
    )
  end
end
