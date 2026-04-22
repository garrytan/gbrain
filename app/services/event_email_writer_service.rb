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

    # Block-builder static run — admin deleted the AI block from the builder
    # but kept Text/CTA/Image blocks. Skip the LLM entirely; the renderer
    # emits the greeting + remaining blocks. Must require blocks.any? so we
    # don't accidentally intercept legacy static_content runs (blocks=[])
    # that have their own static_subject/static_body interpolation path.
    blocks = Array(@run.blocks)
    if blocks.any? && blocks.none? { |b| b["type"] == "ai" }
      log "[EventEmailWriterService:#{@user_email.id}].generate! - static run (no AI block), skipping LLM"
      @user_email.update!(
        status: "generated",
        generated_subject: @event.name,
        generated_body: "",
        personal_references: {},
        generated_at: Time.current
      )
      return @user_email
    end

    # Pre-tagged thin profiles skip context building + LLM entirely
    if @user_email.user_context&.dig("use_static")
      log "[EventEmailWriterService:#{@user_email.id}].generate! - use_static flag set, using static email"
      return apply_static_fallback("Thin profile — no essay data for personalization")
    end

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
      special_instructions: @run.generation_instructions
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

  # The new block-based template renders the greeting and signature blocks
  # itself, so the LLM is instructed to omit them. Defensively strip them
  # in case the model regresses.
  STRIPPED_TYPES = %w[initial_invite follow_up].freeze

  def strip_greeting_and_signoff(body)
    return body if body.blank?
    return body unless STRIPPED_TYPES.include?(@run.email_type)

    cleaned = body.to_s
    cleaned = cleaned.sub(/\A\s*(hi|hey|hello|dear)[^\n,]*,?\s*\n*/i, "")
    cleaned = cleaned.sub(/-Garry\s*\n*Founder,?\s*garryslist\.org\s*\z/i, "")
    cleaned.strip
  end

  def store_result(result)
    body = strip_greeting_and_signoff(result["body"])
    @user_email.update!(
      status: "generated",
      generated_subject: result["subject"],
      generated_body: body,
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
    when "save_the_date"
      [
        "Save the date: #{event_name}",
        build_save_the_date_static_body(first_name, event_name, event_date, location, context[:event_description])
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

  def apply_static_fallback(reason)
    first_name = @user.first_name || "there"
    event_name = @event.name
    event_date = @event.formatted_date
    location = @event.location
    description = @event.description

    subject, body = case @run.email_type
    when "waitlist_invite"
      build_waitlist_invite_static(first_name, event_name, event_date)
    when "static_content"
      build_static_content(first_name, event_name, event_date, location)
    else
      [
        "Save the date: #{event_name}",
        build_save_the_date_static_body(first_name, event_name, event_date, location, description)
      ]
    end

    @user_email.update!(
      status: "generated",
      generated_subject: subject,
      generated_body: body,
      metadata: (@user_email.metadata || {}).merge("generation_note" => reason),
      generated_at: Time.current
    )

    @user_email
  end

  # Static content: admin authored subject + body on the EventEmailRun, with
  # {{token}} placeholders replaced per-recipient. No LLM, no prompt builder.
  # Keep the token list in sync with EventEmailRun::STATIC_CONTENT_TOKENS.
  #
  # Nameless users get "Hi" as the first_name substitution rather than the
  # generic "there" fallback that apply_static_fallback passes in. A typical
  # admin template starts with "{{first_name},\n\n..." — substituting "Hi"
  # produces a natural "Hi," greeting instead of the robotic "there,".
  # Matches the greeting pattern in build_waitlist_invite_static.
  def build_static_content(first_name, event_name, event_date, event_location)
    first_name_token = first_name.present? && first_name != "there" ? first_name : "Hi"
    tokens = {
      "first_name" => first_name_token,
      "event_name" => event_name.to_s,
      "event_date" => event_date.to_s,
      "event_location" => event_location.to_s
    }
    [
      interpolate_tokens(@run.static_subject.to_s, tokens),
      interpolate_tokens(@run.static_body.to_s, tokens)
    ]
  end

  def interpolate_tokens(text, tokens)
    text.gsub(/\{\{(\w+)\}\}/) { |match| tokens.fetch($1, match) }
  end

  def build_waitlist_invite_static(first_name, event_name, event_date)
    subject = "Join the Waitlist - #{event_name}"
    greeting = first_name.present? && first_name != "there" ? "#{first_name}," : "Hi,"

    date_phrase = event_date.present? ? "on #{event_date}" : "soon"

    shared_body = [
      greeting,
      "",
      "Tickets for #{event_name} #{date_phrase} are being released soon. Join the waitlist now and receive the purchase link on a first come, first served basis.",
      "",
      "-Garry\nFounder, garryslist.org"
    ].join("\n")

    [subject, shared_body]
  end

  def build_save_the_date_static_body(first_name, event_name, event_date, location, description)
    parts = ["Hi #{first_name},"]
    parts << ""
    date_loc = ["Please save the date for #{event_name}"]
    date_loc << "on #{event_date}" if event_date.present?
    date_loc << "in #{location}" if location.present?
    parts << "#{date_loc.join(' ')}."
    if description.present?
      parts << ""
      parts << description
    end
    parts << ""
    parts << "Space will be limited and tickets will be available on a first come, first served basis."
    parts << ""
    parts << "More details to come soon."
    parts << ""
    parts << "-Garry\nFounder, garryslist.org"
    parts.join("\n")
  end
end
