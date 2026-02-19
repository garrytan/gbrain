class EventMailer < ApplicationMailer
  default from: "Garry Tan <garry@garryslist.org>"

  def invitation(event_invitation)
    @invitation = event_invitation
    @event = event_invitation.event
    @user = event_invitation.user
    @rsvp_url = event_rsvp_url(
      token: EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    )

    mail(to: @user.email_address, subject: "You're invited: #{@event.name}")
  end
end
