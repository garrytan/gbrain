class BounceInterceptor
  def self.delivering_email(message)
    return unless message.to.present?

    bounced = message.to.select { |email| EmailEvent.bounced?(email) }
    return if bounced.empty?

    remaining = message.to - bounced
    if remaining.empty?
      message.perform_deliveries = false
      Rails.logger.info("[BounceInterceptor] Suppressed email to #{bounced.join(', ')} - all recipients bounced")
    else
      message.to = remaining
      Rails.logger.info("[BounceInterceptor] Removed bounced recipients: #{bounced.join(', ')}")
    end
  end
end
