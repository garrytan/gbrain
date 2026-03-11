# ActionCable channel for real-time outreach draft notifications.
# Admin subscribes per-membership; receives events when AutoDraftJob generates a draft.
#
# Client subscribes:
#   cable.subscriptions.create({ channel: "MembershipOutreachChannel", membership_id: 123 })
#
# Broadcasts:
#   { type: "draft_ready", step: "step_2", email_id: 456 }
class MembershipOutreachChannel < ApplicationCable::Channel
  def subscribed
    reject unless current_user&.admin?
    membership = Membership.find_by(id: params[:membership_id])
    reject unless membership
    stream_for membership
  end
end
