require "test_helper"

class GenerateReminderJobTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)

    # Build a sent response email as the source for the reminder
    @source_email = UserEmail.create!(
      user: @user, email_type: "response", status: "sent",
      generated_body: "Thanks for writing in!",
      generated_subject: "Re: Housing update",
      generated_at: 5.days.ago, sent_at: 5.days.ago
    )

    # Create a reply in the conversation thread (required by the job)
    @reply = UserReply.create!(
      user_email: @source_email, user: @user, inbox_status: "responded",
      raw_body: "Thanks Garry!", extracted_body: "Thanks Garry!",
      from_email: "verified@example.com",
      message_id: "<reminder-job-test@mail.example.com>",
      processing_status: "processed",
      received_at: 6.days.ago,
      conversation_id: @source_email.conversation_id
    )
    @source_email.update!(in_response_to_reply: @reply)

    # Create the reminder email in "generating" state
    @reminder = UserEmail.create!(
      user: @user, email_type: "reminder", status: "generating",
      reminder_for_email_id: @source_email.id,
      conversation_id: @source_email.conversation_id
    )
  end

  test "uses default queue" do
    assert_equal "default", GenerateReminderJob.new.queue_name
  end

  test "generates reminder body from LLM" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_reply",
        input: {
          body: "Hey, just wanted to circle back on housing.\n\n{{signoff}}",
          reasoning: "Brief nudge"
        }
      }],
      usage: { input_tokens: 1000, output_tokens: 80 }
    })

    GenerateReminderJob.perform_now(@reminder.id)

    @reminder.reload
    assert_equal "generated", @reminder.status
    assert_includes @reminder.generated_body, "circle back"
    assert_equal @source_email.subject, @reminder.generated_subject
    assert @reminder.generated_at.present?
  end

  test "marks reminder as failed when LLM errors" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    GenerateReminderJob.perform_now(@reminder.id)

    @reminder.reload
    assert_equal "failed", @reminder.status
    assert @reminder.error_message.present?
    assert_includes @reminder.error_message, "StandardError"
  end

  test "marks reminder as failed when no replies in conversation" do
    # Create a separate source email with NO replies in its conversation
    empty_source = UserEmail.create!(
      user: @user, email_type: "response", status: "sent",
      generated_body: "No replies here",
      generated_subject: "Re: Empty convo",
      generated_at: 5.days.ago, sent_at: 5.days.ago
    )
    empty_reminder = UserEmail.create!(
      user: @user, email_type: "reminder", status: "generating",
      reminder_for_email_id: empty_source.id,
      conversation_id: empty_source.conversation_id
    )

    GenerateReminderJob.perform_now(empty_reminder.id)

    empty_reminder.reload
    assert_equal "failed", empty_reminder.status
    assert_includes empty_reminder.error_message, "No replies"
  end

  test "skips non-generating reminder" do
    @reminder.update!(status: "generated", generated_body: "Already done", generated_at: Time.current)

    AnthropicAdapter.any_instance.expects(:chat).never

    GenerateReminderJob.perform_now(@reminder.id)

    @reminder.reload
    assert_equal "generated", @reminder.status
  end
end
