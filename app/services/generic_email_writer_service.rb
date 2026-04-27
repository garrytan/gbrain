# Per-recipient generator for GenericEmailRun. Builds a minimal user_context
# hash, reuses EventEmailPromptBuilder (which is already user_context-driven),
# calls the LLM via the shared LlmEmailWriter concern, and stores the result
# on the UserEmail record.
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
    @run.static_run?
  end

  # Static run — every recipient gets the admin-authored `static_subject`. We
  # do NOT fall back to `@run.name` (admin-only label) — it was leaking into
  # recipients' inboxes. If static_subject is blank we mark the email failed
  # so the admin sees it in the reviewer instead of silently shipping garbage.
  # EmailRunGenerationService also pre-flights this case before generation
  # kicks off, but this is the in-job safety net.
  #
  # Static runs don't produce a per-recipient body — the email body lives
  # entirely on run.blocks. The approval service snapshots those blocks
  # onto user_email.blocks; generated_body stays blank intentionally.
  def store_static_result
    subject = @run.static_subject.to_s.strip
    if subject.empty?
      @user_email.update!(
        status: "failed",
        error_message: "Static run requires a Subject — set the Subject field on the builder.",
        generated_at: Time.current
      )
      return @user_email
    end

    @user_email.update!(
      status: "generated",
      generated_subject: subject,
      generated_body: "",
      personal_references: {},
      generated_at: Time.current
    )
    @user_email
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

  # Used when the LLM call errors out on a run that DOES have an AI block.
  # Prefer the admin-authored static_subject (the same human-written subject
  # used for static runs); never use @run.name (admin-only label). If blank,
  # mark the email failed so the admin notices in the reviewer.
  def apply_fallback(reason)
    subject = @run.static_subject.to_s.strip
    if subject.empty?
      @user_email.update!(
        status: "failed",
        error_message: "AI generation failed and no Subject fallback set: #{reason}".truncate(500),
        generated_at: Time.current
      )
      return @user_email
    end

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
