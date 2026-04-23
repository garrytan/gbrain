# Per-recipient generator for GenericEmailRun. Builds a minimal user_context
# hash, reuses EventEmailPromptBuilder (which is already user_context-driven),
# calls the LLM via the shared LlmEmailWriter concern, and stores the result
# on the UserEmail record.
#
# Intentionally thin — mirrors EventEmailWriterService for the non-event path
# so the two writers can share infrastructure (prompt builder, LLM concern,
# block renderer) without forking either.
class GenericEmailWriterService
  include VerboseLogging
  include GarryVoiceConcern
  include LlmEmailWriter
  include UserProfileConcern

  def initialize(user_email)
    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
  end

  def generate!
    log "[GenericEmailWriterService:#{@user_email.id}].generate! - starting for #{@user&.name}"

    return apply_fallback("no user") if @user.nil?

    # Static run — no AI block in the builder. Skip the LLM entirely and
    # mark this UserEmail generated with blank ai_body. The EmailBlockRenderer
    # still emits the greeting and every Text/CTA/Image/Divider block; the
    # send just costs nothing and has zero failure surface from the model.
    if static_run?
      return store_static_result
    end

    # Pre-tagged thin profile — skip LLM. EmailRunGenerationService tags
    # waitlist_invite recipients and save_the_date thin profiles
    # (no membership / draft without essays) with use_static so we don't
    # waste tokens trying to personalize against empty context. Mirrors
    # the legacy EventEmailWriterService behavior.
    if @user_email.user_context&.dig("use_static")
      return store_static_result
    end

    context = build_context
    if context.nil?
      @user_email.update!(status: "skipped")
      return @user_email
    end

    prompt = EventEmailPromptBuilder.new(
      user_context: context,
      email_type: @run.email_type,
      special_instructions: @run.generation_instructions
    ).build

    @user_email.update!(
      user_context: context,
      membership_status: context[:membership_status]
    )

    result = call_email_llm(
      prompt,
      tool_name: "write_event_email",
      expected_fields: [:subject, :body, :personal_references],
      channel: :event_email
    )

    if result["error"] || result[:error]
      apply_fallback(result["error"] || result[:error])
    elsif (shape_error = validate_llm_shape(result))
      apply_fallback("llm_shape_invalid: #{shape_error}")
    else
      store_result(result)
    end

    @user_email
  end

  # Validates the shape of what the LLM returned before we persist it. Subject
  # length is bounded so mail clients don't mangle huge subjects; body must be
  # non-empty so we never ship a greeting with nothing; personal_references
  # must be a Hash (or absent) so downstream renderers don't explode.
  def validate_llm_shape(result)
    subject = result["subject"].to_s
    return "missing body" if result["body"].to_s.strip.empty?
    return "subject too short" if subject.length < 5
    return "subject too long (#{subject.length} chars)" if subject.length > 200
    pr = result["personal_references"]
    return "personal_references must be a Hash, got #{pr.class}" if pr && !pr.is_a?(Hash)
    nil
  end

  private

  def static_run?
    Array(@run.blocks).none? { |b| b["type"] == "ai" }
  end

  def store_static_result
    @user_email.update!(
      status: "generated",
      generated_subject: static_subject,
      generated_body: static_fallback_body,
      personal_references: {},
      generated_at: Time.current
    )
    @user_email
  end

  # Subject for use_static recipients. Prefers the run's admin name (when set),
  # then the event name (event-attached runs), then a generic fallback.
  def static_subject
    return @run.name if @run.name.present?
    return @run.event.name if @run.event
    "A note from Garry's List"
  end

  # Body for use_static recipients (waitlist_invite always; save_the_date
  # thin profiles). Generates plain copy so the renderer has something real
  # to substitute into the AI block — without this the email body is blank
  # except for the CTAs (RSVP/Apply/Waitlist) injected by GenericEmailMailer.
  def static_fallback_body
    return "" unless @run.event && @user

    first_name = @user.first_name || "there"
    case @run.email_type
    when "waitlist_invite"
      <<~BODY.strip
        Hi #{first_name},

        I wanted to let you know about #{@run.event.name}. Tap below to add yourself to the waitlist — we'll reach out if a spot opens up.
      BODY
    when "save_the_date"
      <<~BODY.strip
        Hi #{first_name},

        Saving the date for #{@run.event.name}. More details to come — wanted to make sure you had it on your calendar.
      BODY
    else
      <<~BODY.strip
        Hi #{first_name},

        Quick note about #{@run.event.name}.
      BODY
    end
  end

  # Finds the recipient's EventMeetingGroup for you_should_meet emails. Same
  # lookup the legacy EventMailer#load_meeting_group_data used — scans
  # event.event_meeting_groups for one whose member_profiles contain the
  # user's id.
  def lookup_meeting_group
    @run.event.event_meeting_groups
      .detect { |g| g.member_profiles&.any? { |p| p["user_id"].to_i == @user.id } }
  end

  def build_context
    return nil if @user.email_address.blank?

    if @run.event
      # Reuse EventEmailContextBuilder so the prompt input is identical to an
      # event-run initial invite — same name, date, venue, description, rsvp,
      # ticketed flag. Quality parity with the old initial_invite path.
      # For you_should_meet, also resolve the recipient's meeting group so
      # the prompt builder can include group members + talking points.
      meeting_group = (@run.email_type == "you_should_meet") ? lookup_meeting_group : nil
      ctx = EventEmailContextBuilder.build(@user, @run.event, @run.email_type, meeting_group: meeting_group)
      return nil if ctx.nil?
      # When the audience was NOT the event's invite list, recipients won't
      # have an invitation row and rsvp_status resolves to "not_invited" —
      # misleading signal for the LLM (we ARE inviting them now). Drop the key
      # so the prompt builder's conditional emission omits it entirely.
      ctx.delete(:rsvp_status) if ctx[:rsvp_status] == "not_invited"
      ctx
    else
      profile = build_user_profile(@user)
      profile[:is_member] = profile[:membership_status].to_s.in?(%w[active approved])
      profile[:event_name] = @run.name.presence || "Garry's List"
      profile[:rsvp_status] = "n/a"
      profile
    end
  end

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
  end

  def apply_fallback(reason)
    subject = @run.name.presence || "A note from Garry's List"
    # No greeting here — EmailBlockRenderer prepends "Hi {first_name}," at
    # render time via the ai block. Including it in the body too would
    # produce "Hi NAME, Hi NAME," in the sent email.
    body = "This is a placeholder message from Garry's List."
    @user_email.update!(
      status: "generated",
      generated_subject: subject,
      generated_body: body,
      error_message: reason.to_s.truncate(500),
      generated_at: Time.current
    )
    @user_email
  end
end
