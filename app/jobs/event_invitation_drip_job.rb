class EventInvitationDripJob < ApplicationJob
  queue_as :low

  def perform(event_invitation_id)
    invitation = EventInvitation.find_by(id: event_invitation_id)
    return unless invitation

    # Guard: only send if still awaiting reply
    return unless invitation.status == "awaiting_reply"
    # Guard: already completed all drips
    return if invitation.drip_step >= EventInvitation::DRIP_STEPS
    # Guard: bounce check
    return if EmailEvent.bounced?(invitation.user.email_address)

    next_step = invitation.drip_step + 1
    mailer_method = "drip_#{next_step}"

    EventMailer.public_send(mailer_method, invitation).deliver_later
    invitation.advance_drip!(invitation.event.drip_interval_days)
  end
end
