# Generates a personalized welcome email for a new member.
# Creates a UserEmail with email_type "welcome".
#
# Usage:
#   WelcomeEmailGenerator.new(user).generate!
#
class WelcomeEmailGenerator
  include LlmEmailWriter
  include GarryVoiceConcern

  def initialize(user, corrections: nil)
    @user = user
    @screening = user.applicant_screening
    @membership = user.membership
    @corrections = corrections
  end

  def generate!
    email = find_or_create_email

    # Guard: skip if email is already past generating state (another job completed it)
    # Allow failed emails to be retried.
    unless %w[generating pending failed].include?(email.status)
      Rails.logger.info "[WelcomeEmailGenerator] User #{@user.id} email already #{email.status}, skipping"
      return email
    end

    # V2 (conversational onboarding) users get the outreach accept prompt,
    # which references their conversation and generates a warm 150-300 word welcome.
    # V1 users get the original terse welcome prompt (50-80 words).
    if @membership&.v2?
      thread = @membership.conversation_thread || []
      prompt = OutreachPromptBuilder.new(
        user: @user, step: "accept", screening: @screening,
        conversation_thread: thread, corrections: @corrections
      ).build
      tool_name = "write_outreach_email"
      Rails.logger.info "[WelcomeEmailGenerator] Using outreach accept prompt for V2 user #{@user.id}"
    else
      prompt = WelcomePromptBuilder.new(user: @user, screening: @screening, corrections: @corrections).build
      tool_name = "write_welcome_email"
    end

    result = call_email_llm(
      prompt,
      tool_name: tool_name,
      expected_fields: [:subject, :body],
      channel: :welcome
    )

    if result[:error] || result["error"]
      error_msg = result[:error] || result["error"]
      email.update!(status: "failed", failed_stage: "generation", error_message: error_msg.to_s.truncate(1000))
      return email
    end

    email.mark_generated!(
      generated_subject: result["subject"],
      generated_body: result["body"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"]
    )
    email
  end

  private

  def find_or_create_email
    @user.welcome_emails.last || UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generating"
    )
  end
end
