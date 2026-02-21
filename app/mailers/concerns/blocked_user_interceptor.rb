class BlockedUserInterceptor
  def self.delivering_email(message)
    return unless message.to.present?

    blocked = User.where(email_address: message.to).where.not(blocked_at: nil).pluck(:email_address)
    return if blocked.empty?

    remaining = message.to - blocked
    if remaining.empty?
      message.perform_deliveries = false
      Rails.logger.info("[BlockedUserInterceptor] Suppressed email to #{blocked.join(', ')} - blocked users")
    else
      message.to = remaining
      Rails.logger.info("[BlockedUserInterceptor] Removed blocked recipients: #{blocked.join(', ')}")
    end
  end
end
