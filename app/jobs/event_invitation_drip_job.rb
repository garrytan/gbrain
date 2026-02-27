class EventInvitationDripJob < ApplicationJob
  queue_as :low

  def perform(event_invitation_id)
    invitation = EventInvitation.find_by(id: event_invitation_id)
    return unless invitation

    # Guard: only send if still awaiting reply
    return unless invitation.status == "awaiting_reply"
    # Guard: already completed all drips
    return if invitation.drip_step >= EventInvitation::DRIP_STEPS
    # Bounce check handled by EventEmailSendService

    next_step = invitation.drip_step + 1
    EventEmailSendService.new.send_single!(invitation, drip_step: next_step)
  end
end
