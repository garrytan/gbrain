Resend.api_key = Rails.application.credentials.dig(:resend, :api_key) || ENV["RESEND_API_KEY"]

# Retry mail delivery on transient Resend API errors instead of losing emails.
# ActionMailer::MailDeliveryJob inherits from ActiveJob::Base (not our ApplicationJob),
# so we configure retry behavior here after Rails initializes the job class.
Rails.application.config.after_initialize do
  # Rate limit (429): use server's retry-after header, fallback to 1 second.
  # We use rescue_from instead of retry_on because Rails' retry_on wait: proc
  # only receives (executions), not the exception — we need error.retry_after.
  ActionMailer::MailDeliveryJob.rescue_from(Resend::Error::RateLimitExceededError) do |error|
    wait = (error.retry_after.present? && error.retry_after.positive?) ? error.retry_after : 1
    executions = executions_for([Resend::Error::RateLimitExceededError])
    if executions < 5
      retry_job wait: wait.seconds
    else
      raise error
    end
  end

  # Server errors (500): exponential backoff
  ActionMailer::MailDeliveryJob.retry_on(
    Resend::Error::InternalServerError,
    wait: :polynomially_longer,
    attempts: 3
  )
end
