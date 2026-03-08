class EventEmailWriterService
  include VerboseLogging
  include GarryVoiceConcern
  include LlmEmailWriter

  def initialize(user_email)
    @user_email = user_email
    @user = user_email.user
    @run = user_email.event_email_run
    @event = @run.event
  end

  def generate!
    log "[EventEmailWriterService:#{@user_email.id}].generate! - starting for #{@user.name}"

    # Determine meeting group for YSM emails
    meeting_group = if @run.email_type == "you_should_meet"
      @event.event_meeting_groups
        .select { |g| g.member_profiles&.any? { |p| p["user_id"].to_i == @user.id } }
        .first
    end

    context = EventEmailContextBuilder.build(@user, @event, @run.email_type, meeting_group: meeting_group)
    if context.nil?
      log "[EventEmailWriterService:#{@user_email.id}].generate! - user not eligible, skipping"
      @user_email.update!(status: "skipped")
      return @user_email
    end

    prompt = EventEmailPromptBuilder.new(
      user_context: context,
      email_type: @run.email_type,
      special_instructions: @run.special_instructions
    ).build

    # Store context snapshot
    @user_email.update!(
      user_context: context,
      membership_status: context[:membership_status]
    )

    # Call LLM via shared concern
    result = call_email_llm(
      prompt,
      tool_name: "write_event_email",
      expected_fields: [:subject, :body, :personal_references],
      channel: :event_email
    )

    if result["error"] || result[:error]
      handle_error(result["error"] || result[:error], context)
    else
      store_result(result)
    end

    @user_email
  end

  private

  def store_result(result)
    @user_email.update!(
      status: "generated",
      generated_subject: result["subject"],
      generated_body: result["body"],
      personal_references: result["personal_references"] || {},
      llm_prompt: result["llm_prompt"],
      llm_response: result["llm_response"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"],
      generated_at: Time.current
    )

    log "[EventEmailWriterService:#{@user_email.id}].generate! - success, subject: #{result['subject']}"
  end

  def handle_error(error, context)
    log "[EventEmailWriterService:#{@user_email.id}].generate! - falling back to static email"

    first_name = context[:first_name] || "there"
    event_name = context[:event_name]
    event_date = context[:event_date]
    location = context[:event_location]

    subject, body = case @run.email_type
    when "initial_invite"
      [
        "You're invited: #{event_name}",
        "Hi #{first_name} - I'd love to see you at #{event_name}.\n\n#{event_date}\n#{location}\n\n-Garry\nFounder, garryslist.org"
      ]
    when "follow_up"
      [
        "Quick reminder: #{event_name}",
        "Hi #{first_name} - just making sure you saw this. #{event_name} is coming up.\n\n#{event_date}\n#{location}\n\n-Garry\nFounder, garryslist.org"
      ]
    when "you_should_meet"
      [
        "People to meet at #{event_name}",
        "Hi #{first_name} - looking forward to seeing you at #{event_name}. I've put together a group of people I think you'd enjoy meeting.\n\n-Garry\nFounder, garryslist.org"
      ]
    end

    @user_email.update!(
      status: "generated",
      generated_subject: subject,
      generated_body: body,
      error_message: error.to_s.truncate(500),
      generated_at: Time.current
    )
  end
end
