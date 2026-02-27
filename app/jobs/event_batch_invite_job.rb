class EventBatchInviteJob < ApplicationJob
  queue_as :default

  def perform(event_id, invitation_ids)
    invitations = EventInvitation.where(id: invitation_ids)
    EventEmailSendService.new.send_batch!(invitations, drip_step: 1)
  end
end
