class DevRedirectInterceptor
  DEV_RECIPIENT = "garry@garryslist.org"

  def self.delivering_email(message)
    port = ENV.fetch("PORT", "3000")
    original_to = message.to&.join(", ")
    message.subject = "dev debug [#{port}] - #{message.subject}"
    message.to = [DEV_RECIPIENT]
    Rails.logger.info("[DevRedirectInterceptor] Redirected email from #{original_to} → #{DEV_RECIPIENT}")
  end
end
