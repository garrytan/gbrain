# Generates outreach emails for conversational onboarding flow.
# Creates a UserEmail with email_type "outreach".
#
# Usage:
#   OutreachEmailGenerator.new(user, step: "step_1").generate!
#   OutreachEmailGenerator.new(user, step: "accept").generate!
#
# Pattern: follows WelcomeEmailGenerator exactly.
class OutreachEmailGenerator
  include LlmEmailWriter
  include GarryVoiceConcern

  def initialize(user, step:, corrections: nil)
    @user = user
    @screening = user.applicant_screening
    @membership = user.membership
    @step = step.to_s
    @corrections = corrections
  end

  def generate!
    email = find_or_create_email

    unless %w[generating pending failed].include?(email.status)
      Rails.logger.info "[OutreachEmailGenerator] User #{@user.id} email already #{email.status}, skipping"
      return email
    end

    thread = load_conversation_thread
    prompt = OutreachPromptBuilder.new(
      user: @user,
      step: @step,
      screening: @screening,
      conversation_thread: thread,
      corrections: @corrections
    ).build

    result = call_email_llm(
      prompt,
      tool_name: "write_outreach_email",
      expected_fields: expected_fields_for_step,
      channel: :outreach
    )

    if result[:error] || result["error"]
      error_msg = result[:error] || result["error"]
      email.mark_failed!(error_msg)
      return email
    end

    # Follow-up steps: default subject to "Re: [original subject]" if LLM omitted it
    subject = result["subject"].presence || default_reply_subject
    email.mark_generated!(
      generated_subject: subject,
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
    # Find existing draft for this step, or create new
    existing = @user.user_emails
      .where(email_type: "outreach", outreach_step: @step)
      .where(status: %w[generating pending failed generated])
      .last

    return existing if existing

    # Ensure conversation_id threading
    conversation_id = @membership&.outreach_conversation_id

    UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: @step,
      status: "generating",
      conversation_id: conversation_id
    )
  end

  def load_conversation_thread
    conversation_id = @membership&.outreach_conversation_id
    return [] unless conversation_id

    emails = UserEmail.where(conversation_id: conversation_id)
      .where(status: %w[generated approved sent])
      .order(:created_at)
    replies = UserReply.where(conversation_id: conversation_id).order(:created_at)

    (emails.map { |e| { type: :outbound, at: e.created_at, subject: e.subject, body: e.final_body || e.generated_body || e.body, step: e.outreach_step } } +
     replies.map { |r| { type: :inbound, at: r.created_at, body: r.extracted_body || r.raw_body } })
      .sort_by { |m| m[:at] }
  end

  def expected_fields_for_step
    if @step == "reject"
      [:body]
    else
      [:subject, :body]
    end
  end

  # For follow-up steps, use "Re: [step_1 subject]" when LLM doesn't provide one
  def default_reply_subject
    return nil if @step == "step_1"
    first_email = @user.user_emails.outreach
      .where(outreach_step: "step_1", status: %w[generated approved sent])
      .order(:created_at).first
    return nil unless first_email
    original = first_email.final_subject || first_email.generated_subject || first_email.subject
    return nil unless original.present?
    original.start_with?("Re: ") ? original : "Re: #{original}"
  end
end
