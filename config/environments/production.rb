require "active_support/core_ext/integer/time"

Rails.application.configure do
  # Settings specified here will take precedence over those in config/application.rb.

  # Code is not reloaded between requests.
  config.enable_reloading = false

  # Eager load code on boot for better performance and memory savings (ignored by Rake tasks).
  config.eager_load = true

  # Pre-launch mode: require invite code for anonymous visitors
  # Set INVITE_CODE env var to enable, or set to false to disable
  config.prelaunch_mode = ENV["INVITE_CODE"].present?

  # Full error reports are disabled.
  config.consider_all_requests_local = false

  # Turn on fragment caching in view templates.
  config.action_controller.perform_caching = true

  # Cache assets for far-future expiry since they are all digest stamped.
  config.public_file_server.headers = { "cache-control" => "public, max-age=#{1.year.to_i}" }

  # Enable serving of images, stylesheets, and JavaScripts from an asset server.
  # config.asset_host = "http://assets.example.com"

  # Store uploaded files on Amazon S3 (see config/storage.yml for options).
  config.active_storage.service = :amazon

  # Assume all access to the app is happening through a SSL-terminating reverse proxy.
  config.assume_ssl = true

  # Fly.io internal WireGuard mesh (fdaa::/16) — so request.remote_ip
  # correctly strips internal hops when parsing X-Forwarded-For
  config.action_dispatch.trusted_proxies = ActionDispatch::RemoteIp::TRUSTED_PROXIES + [IPAddr.new("fdaa::/16")]

  # Force all access to the app over SSL, use Strict-Transport-Security, and use secure cookies.
  config.force_ssl = true

  # Skip http-to-https redirect for the default health check endpoint.
  # config.ssl_options = { redirect: { exclude: ->(request) { request.path == "/up" } } }

  # Log to STDOUT with the current request id as a default log tag.
  config.log_tags = [:request_id]
  config.logger   = ActiveSupport::TaggedLogging.logger(STDOUT)

  # Change to "debug" to log everything (including potentially personally-identifiable information!).
  config.log_level = ENV.fetch("RAILS_LOG_LEVEL", "info")

  # Prevent health checks from clogging up the logs.
  config.silence_healthcheck_path = "/up"

  # Don't log any deprecations.
  config.active_support.report_deprecations = false

  # Redis for cache (Rack::Attack throttle state, IP blocklist, admin nav counts).
  # Falls back to memory_store if REDIS_URL is not set (deploy-safe).
  if ENV["REDIS_URL"].present?
    config.cache_store = :redis_cache_store, {
      url: ENV["REDIS_URL"],
      error_handler: ->(method:, returning:, exception:) {
        Rails.logger.warn("[Redis Cache] #{method} failed: #{exception.class}: #{exception.message}")
      }
    }
  else
    config.cache_store = :solid_cache_store
  end

  # Replace the default in-process and non-durable queuing backend for Active Job.
  config.active_job.queue_adapter = :solid_queue
  config.solid_queue.connects_to = { database: { writing: :queue } }

  # Ignore bad email addresses and do not raise email delivery errors.
  # Set this to true and configure the email server for immediate delivery to raise delivery errors.
  # config.action_mailer.raise_delivery_errors = false

  # Set host to be used by links generated in mailer templates.
  # Site constants loaded from config/constants.yml via AppConstants
  site_config = Rails.application.config_for(:constants).deep_symbolize_keys[:site]
  config.action_mailer.default_url_options = { host: site_config[:host], protocol: "https" }
  config.action_mailer.asset_host = site_config[:base_url]

  # Resend API for transactional emails (enables open/click tracking + webhook correlation)
  # API key set in config/initializers/resend.rb
  config.action_mailer.delivery_method = :resend

  # Enable locale fallbacks for I18n (makes lookups for any locale fall back to
  # the I18n.default_locale when a translation cannot be found).
  config.i18n.fallbacks = true

  # Do not dump schema after migrations.
  config.active_record.dump_schema_after_migration = false

  # Only use :id for inspections in production.
  config.active_record.attributes_for_inspect = [:id]

  # Enable DNS rebinding protection and other `Host` header attacks.
  config.hosts = ["garryslist.org", ".garryslist.org", "gli.st", "root.ycombinator.com", "garryslist.fly.dev"]
  # Skip host validation for Fly.io health checks (internal Host header).
  config.host_authorization = { exclude: ->(request) { request.path == "/up" } }

  # HSTS: 2 years + subdomains + preload flag for HSTS preload list eligibility.
  config.ssl_options = { hsts: { max_age: 2.years.to_i, subdomains: true, preload: true } }
end
