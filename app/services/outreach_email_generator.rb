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

    thread = @membership&.conversation_thread || []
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
      email.update!(status: "failed", failed_stage: "generation", error_message: error_msg.to_s.truncate(1000))
      return email
    end

    # Follow-up steps: default subject to "Re: [original subject]" if LLM omitted it
    subject = result["subject"].presence || default_reply_subject

    # Store suggested topic in metadata for admin dossier
    question_fields = OutreachPromptBuilder.new(
      user: @user, step: @step, screening: @screening, conversation_thread: thread
    ).send(:question_fields_for_exchange) rescue []
    suggested_topic = question_fields.first&.humanize

    email.mark_generated!(
      generated_subject: subject,
      generated_body: result["body"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"]
    )
    email.update!(metadata: (email.metadata || {}).merge("suggested_topic" => suggested_topic)) if suggested_topic.present?

    # Accept/reject emails auto-send — admin already confirmed the decision,
    # so there's no draft review step. Approve and queue for delivery.
    if %w[accept reject].include?(@step) && email.status == "generated"
      OutreachStepService.approve_and_queue!(email)
    end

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

  def expected_fields_for_step
    if @step == "reject"
      [:body]
    elsif @step == "step_1"
      [:subject, :body]
    else
      # Follow-up steps: body required, subject optional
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
