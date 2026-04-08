# Generates an AI follow-up nudge for a conversation where the user hasn't replied.
# Reuses ResponsePromptBuilder with reminder instructions (single-shot, no tool loop).
#
#   REMINDER GENERATION FLOW
#
#   ┌──────────────────────────────────────┐
#   │ Find reminder email + source email   │
#   │ Build conversation thread            │
#   └──────────────┬───────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ ResponsePromptBuilder                │
#   │ (reply: last_reply_in_thread,        │
#   │  instructions: "nudge context")      │
#   └──────────────┬───────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ call_email_llm (single-shot)         │
#   │ → forced write_reply tool            │
#   └──────────────┬───────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────┐
#   │ Update reminder → "generated"        │
#   └──────────────────────────────────────┘
#
class GenerateReminderJob < ApplicationJob
  include LlmEmailWriter
  include GarryVoiceConcern
  self.priority = Priority::Pipeline

  def perform(reminder_email_id)
    reminder = UserEmail.find(reminder_email_id)
    return unless reminder.status == "generating"

    source_email = reminder.reminder_for_email
    thread = source_email.conversation_thread  # defined in UserEmail — returns sorted emails + replies
    user = reminder.user

    # Find last inbound reply in the conversation
    last_reply = thread.select { |m| m.is_a?(UserReply) }.last
    unless last_reply
      reminder.mark_failed!("No replies in conversation to follow up on", failed_stage: "generation")
      return
    end

    # Calculate time since last reply
    last_reply_at = last_reply.received_at || last_reply.created_at
    days_since = ((Time.current - last_reply_at) / 1.day).round

    instructions = "This is a follow-up. They haven't replied in #{days_since} #{'day'.pluralize(days_since)}. " \
                   "Write a brief nudge or ask a new question. Don't mention the delay explicitly."

    prompt = ResponsePromptBuilder.new(
      reply: last_reply,
      conversation_thread: thread,
      user: user,
      screening: user&.applicant_screening,
      instructions: instructions
    ).build

    result = call_email_llm(
      prompt,
      tool_name: "write_reply",
      expected_fields: [:body, :reasoning],
      channel: :response
    )

    if result[:error] || result["error"]
      error_msg = result[:error] || result["error"]
      reminder.mark_failed!(error_msg, failed_stage: "generation")
      return
    end

    reminder.mark_generated!(
      generated_subject: source_email.subject,
      generated_body: result["body"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"]
    )
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[GenerateReminderJob] Reminder email #{reminder_email_id} not found"
  rescue => e
    Rails.logger.error "[GenerateReminderJob] Failed for email #{reminder_email_id}: #{e.class} - #{e.message}"
    reminder&.mark_failed!("#{e.class}: #{e.message}".truncate(500), failed_stage: "generation")
  end
end
