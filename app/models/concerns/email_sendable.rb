# Shared send-lifecycle state transitions for email models.
# Including model must have: status, sent_at, sent_message_id, error_message columns.
#
#   ┌───────┐    ┌─────────┐    ┌──────┐
#   │ ready │───▶│ sending │───▶│ sent │
#   └───────┘    └────┬────┘    └──────┘
#                     │
#                     ▼
#                ┌────────┐
#                │ failed │
#                └────────┘
module EmailSendable
  extend ActiveSupport::Concern

  def mark_sending!
    update!(status: "sending")
  end

  def mark_sent!(message_id)
    update!(status: "sent", sent_at: Time.current, sent_message_id: message_id)
  end

  def mark_failed!(error)
    update!(status: "failed", error_message: "#{error.class}: #{error.message}".truncate(500))
  end
end
