class EventMailer < ApplicationMailer
  default from: "Garry Tan <garry@garryslist.org>"

  def drip_1(event_invitation)
    set_invitation_vars(event_invitation)
    send_template(1, default_subject: "You're invited: #{@event.name}", show_rsvp: true)
  end

  def drip_2(event_invitation)
    set_invitation_vars(event_invitation)
    send_template(2, default_subject: "Quick reminder: #{@event.name}", show_rsvp: true)
  end

  def drip_3(event_invitation)
    set_invitation_vars(event_invitation)
    send_template(3, default_subject: "Last chance to RSVP: #{@event.name}", show_rsvp: true)
  end

  def confirmation(event_invitation)
    set_invitation_vars(event_invitation)
    send_template(:confirmation, default_subject: "You're confirmed: #{@event.name}", show_rsvp: false)
  end

  # No @unsubscribe_token here — this is a one-off post-RSVP email, not a drip campaign.
  # Transactional emails don't need List-Unsubscribe headers.
  def you_should_meet(event_meeting_email)
    @email = event_meeting_email
    @user = event_meeting_email.user
    @group = event_meeting_email.event_meeting_group
    @event = event_meeting_email.event
    @first_name = @user.name&.split&.first || "there"
    @other_members = @group.other_members(@user.id)
    @talking_points = @group.talking_points
    @is_today = @event.event_date.present? &&
      Time.use_zone("America/Los_Angeles") { @event.event_date.in_time_zone.to_date == Date.current }

    mail(to: @user.email_address, subject: @email.subject)
  end

  private

  def set_invitation_vars(event_invitation)
    @invitation = event_invitation
    @event = event_invitation.event
    @user = event_invitation.user
    @first_name = @user.name&.split&.first || "there"
    @rsvp_url = event_rsvp_url(
      token: EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    )
    @unsubscribe_token = generate_unsubscribe_token(@user, "event")
  end

  def send_template(step_or_key, default_subject:, show_rsvp:)
    @show_rsvp = show_rsvp
    has_custom = step_or_key.is_a?(Integer) ? @event.has_custom_drip?(step_or_key) : @event.has_custom_confirmation?

    if has_custom
      if step_or_key.is_a?(Integer)
        @custom_subject = @event.drip_subject_for(step_or_key, first_name: @first_name)
        @custom_body = @event.drip_body_for(step_or_key, first_name: @first_name)
      else
        @custom_subject = @event.confirmation_subject_for(first_name: @first_name)
        @custom_body = @event.confirmation_body_for(first_name: @first_name)
      end
      mail(to: @user.email_address, subject: @custom_subject, template_name: "custom_drip")
    else
      template = step_or_key.is_a?(Integer) ? "drip_#{step_or_key}" : step_or_key.to_s
      mail(to: @user.email_address, subject: default_subject, template_name: template)
    end
  end
end
