# Sends an approved response email via UserMailer.
class SendResponseJob < ApplicationJob
  queue_as :high

  def perform(user_email_id)
    email = UserEmail.find(user_email_id)
    return unless email.status == "approved"

    UserMailer.response(email).deliver_now
    email.mark_sent!
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[SendResponseJob] UserEmail #{user_email_id} not found"
  end
end
