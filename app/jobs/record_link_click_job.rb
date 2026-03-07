class RecordLinkClickJob < ApplicationJob
  queue_as :default

  def perform(short_link_id, user_id, user_email_id, ip, user_agent, referrer)
    LinkClick.create!(
      short_link_id: short_link_id,
      user_id: user_id,
      user_email_id: user_email_id,
      ip_address: ip,
      user_agent: user_agent,
      referrer: referrer
    )
  rescue ActiveRecord::InvalidForeignKey, ActiveRecord::RecordInvalid => e
    Rails.logger.warn("[LinkClick] FK error, click lost: #{e.message}")
  end
end
