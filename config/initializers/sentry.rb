Sentry.init do |config|
  config.dsn = ENV["SENTRY_DSN"]
  config.breadcrumbs_logger = [:active_support_logger, :http_logger]
  config.send_default_pii = true

  # Enable in production and staging
  config.enabled_environments = %w[production staging]

  # Send structured logs to Sentry (5GB/month free)
  # Use Sentry.logger.warn/error directly — the :logger patch
  # (auto-forward Rails.logger) doesn't exist in sentry-ruby 6.3.x yet
  config.enable_logs = true

  # Performance monitoring - sample more for background jobs
  config.traces_sampler = lambda do |sampling_context|
    transaction = sampling_context[:transaction_context]
    op = transaction[:op]

    case op
    when /active_job/
      0.5  # 50% of background jobs
    when /rack\.request/
      0.1  # 10% of web requests
    else
      0.1
    end
  end
end
