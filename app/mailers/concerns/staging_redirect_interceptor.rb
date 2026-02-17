class StagingRedirectInterceptor
  STAGING_RECIPIENT = "hello+staging@garryslist.org"

  def self.delivering_email(message)
    original_to = message.to&.join(", ")
    message.subject = "[STAGING] #{message.subject}"
    message.to = [STAGING_RECIPIENT]
    Rails.logger.info("[StagingRedirectInterceptor] Redirected email from #{original_to} → #{STAGING_RECIPIENT}")
  end
end
