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
      generated_subject: @run.name.presence || "A note from Garry's List",
      generated_body: "",
      personal_references: {},
      generated_at: Time.current
    )
    @user_email
  end

  def build_context
    return nil if @user.email_address.blank?

    if @run.event
      # Reuse EventEmailContextBuilder so the prompt input is identical to an
      # event-run initial invite — same name, date, venue, description, rsvp,
      # ticketed flag. Quality parity with the old initial_invite path.
      ctx = EventEmailContextBuilder.build(@user, @run.event, @run.email_type)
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
