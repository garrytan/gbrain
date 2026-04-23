class GenericEmailMailer < ApplicationMailer
  layout "mailer_minimal", only: [:ai_generic_email]

  helper UserEmailHelper
  include UserEmailHelper

  default from: -> { from_address(:events, display_name: "Garry Tan", local_part: "garry") }

  # AI-generated audience-filtered email. Body composition happens in the view
  # via EmailBlockRenderer over @blocks (which may include dynamically-injected
  # per-recipient CTA blocks for event-attached runs — RSVP, ApplyMembership,
  # Waitlist, ActBlue). Static runs (no AI block) skip the LLM and render the
  # static blocks plus injected CTAs.
  def ai_generic_email(user_email, body_override: nil)
    body = body_override || user_email.body.to_s

    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
    @body = body
    @unsubscribe_token = generate_unsubscribe_token_for(@user_email)

    # Per-recipient dynamic CTAs (RSVP, Apply, Waitlist) are computed here
    # and appended to the run's static blocks before rendering. The user_email's
    # email_type carries the historical event_<type> tag for migrated rows;
    # event-attached runs created post-consolidation use the run.email_type
    # directly. EventEmailPromptBuilder explicitly omits these URLs from the
    # LLM body on the assumption the template injects them — that contract is
    # preserved here.
    @blocks = blocks_with_dynamic_ctas(@run.blocks, @user_email, @run, @user)

    mail(
      to: @user.email_address,
      reply_to: user_email.reply_to_address,
      subject: user_email.subject.presence || @run.name
    )
  end

  private

  # Returns the run's blocks plus any dynamic CTA blocks needed for this
  # recipient + email_type combo. Skips entirely when the run has no event
  # (pure generic blast — no event-specific CTA semantics).
  def blocks_with_dynamic_ctas(blocks, user_email, run, user)
    blocks = Array(blocks)
    event = run.event
    return blocks if event.nil?

    effective_type = effective_email_type(user_email, run)
    extras = build_cta_blocks(effective_type, event, user, user_email)
    blocks + extras
  end

  # Resolves the underlying email type for CTA dispatch. Migrated user_emails
  # carry the legacy "event_<type>" string; net-new generic event-typed runs
  # have user_email.email_type == "generic" and the type lives on run.email_type.
  def effective_email_type(user_email, run)
    if user_email.email_type.to_s.start_with?("event_")
      user_email.email_type.sub("event_", "")
    else
      run.email_type.to_s
    end
  end

  def build_cta_blocks(email_type, event, user, user_email)
    case email_type
    when "initial_invite", "follow_up"
      [build_invite_cta(event, user)].compact
    when "save_the_date"
      blocks = []
      blocks << apply_cta(user) unless user.member?
      blocks << actblue_cta(event) if event.ticketed? && event.actblue_form_url.present?
      blocks
    when "waitlist_invite"
      cta = user.member? ? waitlist_cta(event, user) : apply_cta(user)
      [cta].compact
    else
      []
    end
  end

  # Free events get an RSVP button; ticketed events get the ActBlue link.
  # Belt-and-suspenders: if a ticketed event somehow has a blank actblue_form_url
  # (model validation guards against this but raw SQL can bypass it), fall back
  # to the RSVP token so the recipient never gets an email with no CTA at all.
  def build_invite_cta(event, user)
    if event.ticketed? && event.actblue_form_url.present?
      actblue_cta(event)
    else
      rsvp_cta(event, user)
    end
  end

  def rsvp_cta(event, user)
    {
      "id" => SecureRandom.uuid,
      "type" => "cta",
      "style" => "button",
      "label" => "RSVP Now",
      "url" => event_rsvp_url(token: EventInvitation.generate_rsvp_token(user_id: user.id, event_id: event.id))
    }
  end

  def actblue_cta(event)
    {
      "id" => SecureRandom.uuid,
      "type" => "cta",
      "style" => "link",
      "label" => "Tickets",
      "url" => event.actblue_form_url
    }
  end

  def apply_cta(user)
    {
      "id" => SecureRandom.uuid,
      "type" => "cta",
      "style" => "button",
      "label" => "Apply for Membership",
      "url" => build_magic_link_urls(user)[:apply]
    }
  end

  def waitlist_cta(event, user)
    {
      "id" => SecureRandom.uuid,
      "type" => "cta",
      "style" => "button",
      "label" => "Join Waitlist",
      "url" => event_waitlist_url(token: EventWaitlistEntry.generate_waitlist_token(user_id: user.id, event_id: event.id))
    }
  end
end
