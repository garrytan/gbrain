class EventAutoInviteJob < ApplicationJob
  queue_as :low

  def perform(user_id)
    user = User.find_by(id: user_id)
    return unless user&.membership&.active? || user&.membership&.approved?

    score = user.applicant_screening&.affinity_score
    return unless score

    Event.where(auto_invite_enabled: true).where.not(score_threshold: nil).find_each do |event|
      next unless score >= event.score_threshold
      next if EventInvitation.exists?(event: event, user: user)

      invitation = EventInvitation.create!(
        event: event,
        user: user,
        status: "awaiting_reply"
      )
      invitation.start_drip!(event.drip_interval_days)
      EventMailer.drip_1(invitation).deliver_later
    end
  end
end
