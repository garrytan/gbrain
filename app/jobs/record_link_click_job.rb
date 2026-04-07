class RecordLinkClickJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(short_link_id, user_id, user_email_id, ip, user_agent, referrer)
    LinkClick.create!(
      short_link_id: short_link_id,
      user_id: user_id,
      user_email_id: user_email_id,
      ip_address: ip,
      user_agent: user_agent,
      referrer: referrer
    )

    bridge_to_email_event(short_link_id, user_id, user_email_id)
  rescue ActiveRecord::InvalidForeignKey, ActiveRecord::RecordInvalid => e
    Rails.logger.warn("[LinkClick] FK error, click lost: #{e.message}")
  end

  private

  def bridge_to_email_event(short_link_id, user_id, user_email_id)
    return unless user_email_id

    user_email = UserEmail.find_by(id: user_email_id)
    unless user_email
      Rails.logger.info("[LinkClick] Bridge: skipped, UserEmail ##{user_email_id} not found")
      return
    end

    unless user_email.sent_message_id
      Rails.logger.info("[LinkClick] Bridge: skipped, no sent_message_id for UserEmail ##{user_email_id}")
      return
    end

    short_link = ShortLink.find_by(id: short_link_id)
    email_address = user_email.user&.email_address
    unless email_address
      Rails.logger.info("[LinkClick] Bridge: skipped, no email_address for UserEmail ##{user_email_id}")
      return
    end

    # Idempotency: skip if this exact click was already bridged (Sidekiq at-least-once retry)
    return if EmailEvent.where(
      resend_email_id: user_email.sent_message_id,
      user_id: user_id,
      event_type: "clicked"
    ).where("payload->>'short_link_id' = ?", short_link_id.to_s).exists?

    EmailEvent.create!(
      email_address: email_address,
      event_type: "clicked",
      resend_email_id: user_email.sent_message_id,
      mailer_class: user_email.derived_mailer_class,
      clicked_url: short_link&.original_url,
      user_id: user_id,
      payload: { source: "gli_st_bridge", short_link_id: short_link_id }
    )

    Rails.logger.info("[LinkClick] Bridge: created EmailEvent for UserEmail ##{user_email_id}, mailer=#{user_email.derived_mailer_class}")
  rescue ActiveRecord::RecordNotUnique
    # Concurrent retry hit the unique index — safe to ignore
    Rails.logger.info("[LinkClick] Bridge: duplicate absorbed for UserEmail ##{user_email_id}, short_link=#{short_link_id}")
  rescue => e
    Rails.logger.warn("[LinkClick] Bridge: failed for UserEmail ##{user_email_id}: #{e.class} #{e.message}")
  end
end
