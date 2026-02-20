class EventDripSchedulerJob < ApplicationJob
  queue_as :low

  def perform
    EventInvitation.needs_drip.find_each do |invitation|
      EventInvitationDripJob.perform_later(invitation.id)
    end
  end
end
