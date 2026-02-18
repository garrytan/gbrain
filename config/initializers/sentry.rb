Sentry.init do |config|
  config.dsn = ENV["SENTRY_DSN"]
  config.breadcrumbs_logger = [:active_support_logger, :http_logger]
  config.send_default_pii = true

  # Enable in production and staging
  config.enabled_environments = %w[production staging]

  # Send application logs to Sentry (5GB/month free)
  config.enable_logs = true

  # Route Rails.logger calls to Sentry Logs
  config.enabled_patches = [:logger]

  # Only send warn+ to stay under free tier and avoid noise
  config.before_send_log = lambda do |log|
    return if log.level == :info || log.level == :debug
    log
  end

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
