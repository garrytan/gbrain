Sentry.init do |config|
  config.dsn = ENV["SENTRY_DSN"]
  config.breadcrumbs_logger = [:active_support_logger, :http_logger]
  config.send_default_pii = true

  # Derive environment from Fly.io app name, not Rails.env
  # Prevents local dev from polluting production/staging in Sentry
  config.environment = case ENV["FLY_APP_NAME"]
                       when "garryslist" then "production"
                       when "garryslist-staging" then "staging"
                       else "development"
                       end
  config.enabled_environments = %w[production staging]

  # Structured logging to Sentry (5GB/month free)
  # sentry-rails (git master) auto-attaches Rails log subscribers
  # for action_controller, active_record, active_job, action_mailer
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
