class EventAutoInviteJob < ApplicationJob
  self.priority = Priority::User::Async

  def perform(user_id)
    user = User.find_by(id: user_id)
    return unless user&.membership&.active? || user&.membership&.approved?
    return unless user.event_notifications

    score = user.applicant_screening&.affinity_score
    return unless score

    Event.where(auto_invite_enabled: true).where.not(score_threshold: nil).find_each do |event|
      next unless score >= event.score_threshold
      next if EventInvitation.exists?(event: event, user: user)

      EventInvitation.create!(
        event: event,
        user: user,
        status: "awaiting_reply"
      )
    rescue => e
      Rails.logger.error("[EventAutoInviteJob] Failed for event ##{event.id}, user ##{user_id}: #{e.class}: #{e.message}")
    end
  end
end
