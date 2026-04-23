class EventMailer < ApplicationMailer
  helper UserEmailHelper
  include UserEmailHelper

  default from: -> { from_address(:events, display_name: "Garry Tan", local_part: "garry") }

  # RSVP confirmation when a user confirms attendance via the magic-link
  # RSVP flow. Independent of the batch AI email pipeline (which now lives
  # entirely under GenericEmailMailer post-EventEmailRun consolidation).
  def confirmation(event_invitation)
    @invitation = event_invitation
    @event = event_invitation.event
    @user = event_invitation.user
    @first_name = @user.name&.split&.first || "there"
    @unsubscribe_token = generate_unsubscribe_token(@user, "event")

    mail(to: @user.email_address, subject: "You're confirmed: #{@event.name}")
  end
end
