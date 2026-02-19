class EventMailer < ApplicationMailer
  default from: "Garry Tan <garry@garryslist.org>"

  def drip_1(event_invitation)
    set_invitation_vars(event_invitation)
    send_drip(1, default_subject: "You're invited: #{@event.name}")
  end

  def drip_2(event_invitation)
    set_invitation_vars(event_invitation)
    send_drip(2, default_subject: "Quick reminder: #{@event.name}")
  end

  def drip_3(event_invitation)
    set_invitation_vars(event_invitation)
    send_drip(3, default_subject: "Last chance to RSVP: #{@event.name}")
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
  end

  def send_drip(step, default_subject:)
    if @event.has_custom_drip?(step)
      @custom_subject = @event.drip_subject_for(step, first_name: @first_name)
      @custom_body = @event.drip_body_for(step, first_name: @first_name)
      mail(to: @user.email_address, subject: @custom_subject, template_name: "custom_drip")
    else
      mail(to: @user.email_address, subject: default_subject)
    end
  end
end
