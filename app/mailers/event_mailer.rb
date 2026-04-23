class EventMailer < ApplicationMailer
  layout "mailer_minimal", only: [:ai_event_email, :ai_ysm_email]

  helper UserEmailHelper
  include UserEmailHelper

  default from: -> { from_address(:events, display_name: "Garry Tan", local_part: "garry") }

  def confirmation(event_invitation)
    @invitation = event_invitation
    @event = event_invitation.event
    @user = event_invitation.user
    @first_name = @user.name&.split&.first || "there"
    @unsubscribe_token = generate_unsubscribe_token(@user, "event")

    mail(to: @user.email_address, subject: "You're confirmed: #{@event.name}")
  end

  # AI-generated personalized event email (initial invite, follow-up, or you should meet).
  # Body is LLM-generated and stored on the UserEmail record.
  # Uses Gmail compose format (like digest emails) for natural appearance.
  def ai_event_email(user_email, body_override: nil)
    body = body_override || user_email.body
    raise ArgumentError, "user_email.body is blank" if body.blank?

    @user_email = user_email
    @user = user_email.user
    @event = user_email.event_email_run.event
    @body = body
    @magic_link_urls = build_magic_link_urls(@user)
    @email_type = user_email.email_type

    # RSVP button for invite/follow-up emails (not YSM — they already confirmed).
    # Ticketed events use the ActBlue form URL as a raw link at the bottom instead of an RSVP button.
    # Belt-and-suspenders: Event#actblue_form_url presence is validated at the model layer
    # when ticketed, but update_columns/raw SQL can bypass that — fall back to the RSVP token
    # so the recipient never gets an email with no CTA at all.
    if @email_type.in?(%w[event_initial_invite event_follow_up])
      if @event.ticketed? && @event.actblue_form_url.present?
        @actblue_url = @event.actblue_form_url
      else
        @rsvp_url = event_rsvp_url(
          token: EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
        )
      end
      @unsubscribe_token = generate_unsubscribe_token_for(@user_email)
    end
    # No @unsubscribe_token for YSM — transactional

    # Save the Date: marketing email with status-aware CTA for non-members.
    # Ticketed events append the ActBlue form URL at the bottom so recipients
    # can buy tickets directly from the save-the-date.
    if @email_type == "event_save_the_date"
      @unsubscribe_token = generate_unsubscribe_token_for(@user_email)
      @membership_status = @user.membership&.status
      @apply_url = @magic_link_urls[:apply] unless @user.member?
      @actblue_url = @event.actblue_form_url if @event.ticketed? && @event.actblue_form_url.present?
    end

    # Waitlist Invite: members get waitlist button, non-members get apply button.
    # NOTE: Waitlist semantics for ticketed events are intentionally NOT handled
    # here — "waitlist" presumes capacity/membership gating, which is a different
    # product flow from "tickets on sale". If you ever send a waitlist_invite for
    # a ticketed event, decide separately whether it should show the ActBlue link.
    if @email_type == "event_waitlist_invite"
      @unsubscribe_token = generate_unsubscribe_token_for(@user_email)
      @membership_status = @user.membership&.status || "none"
      if @user.member?
        @waitlist_url = event_waitlist_url(
          token: EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
        )
      else
        @apply_url = @magic_link_urls[:apply]
      end
    end

    # Static Content: admin-authored body, no CTA button, unsubscribe required.
    # The admin embeds any links (e.g. ActBlue) directly in the body text.
    if @email_type == "event_static_content"
      @unsubscribe_token = generate_unsubscribe_token_for(@user_email)
    end

    # YSM emails use a hybrid template: AI intro + structured group/member sections
    template = if @email_type == "event_you_should_meet"
      load_meeting_group_data
      "ai_ysm_email"
    else
      "ai_event_email"
    end

    mail(
      to: @user.email_address,
      reply_to: user_email.reply_to_address,
      subject: user_email.subject,
      template_name: template
    ) do |format|
      format.html
      format.text
    end
  end

  private

  # Load meeting group data for hybrid AI YSM emails.
  # Looks up the group the same way the static you_should_meet mailer does.
  def load_meeting_group_data
    @group = @event.event_meeting_groups
      .detect { |g| g.member_profiles&.any? { |p| p["user_id"].to_i == @user.id } }
    @other_members = @group&.other_members(@user.id) || []
    @talking_points = @group&.talking_points
    @first_name = @user.name&.split&.first || "there"
  end
end
