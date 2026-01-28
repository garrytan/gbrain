Sentry.init do |config|
  config.dsn = ENV["SENTRY_DSN"]
  config.breadcrumbs_logger = [:active_support_logger, :http_logger]
  config.send_default_pii = true

  # Only enable in production
  config.enabled_environments = %w[production]

  # Performance monitoring (10% of transactions)
  config.traces_sample_rate = 0.1
end
