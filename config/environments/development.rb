require "active_support/core_ext/integer/time"

Rails.application.configure do
  # Settings specified here will take precedence over those in config/application.rb.

  # Allow ngrok tunnels for webhook testing (e.g. Mosaic webhooks)
  config.hosts << /.*\.ngrok-free\.dev\z/
  # Allow Garry's Guide host (and any *.lvh.me subdomain so devs can point a host header
  # at the local Rails server, e.g. `curl -H "Host: garrysguide.lvh.me" http://localhost:3000/`).
  config.hosts << /\Agarrysguide\.[a-z\.]+\z/
  config.hosts << "garrysguide.lvh.me"
  # Allow Root Access hosts (prod + staging) so devs can point a Host header
  # at the local Rails server to test outlet-specific views (404 page, etc.).
  config.hosts << "root.ycombinator.com"
  config.hosts << "root.ycstage.com"
  # Allow a Docker container (e.g. a local gbrain harness) to reach this
  # dev server over host.docker.internal — needed to drive the change-set
  # edit bridge end-to-end against a local Garry's List.
  config.hosts << "host.docker.internal"

  # Make code changes take effect immediately without server restart.
  config.enable_reloading = true

  config.eager_load = false

  # Show full error reports (set ERROR_PAGES=1 to preview production error pages)
  config.consider_all_requests_local = ENV["ERROR_PAGES"] != "1"

  # Enable server timing.
  config.server_timing = true

  # Enable/disable Action Controller caching. By default Action Controller caching is disabled.
  # Run rails dev:cache to toggle Action Controller caching.
  if Rails.root.join("tmp/caching-dev.txt").exist?
    config.action_controller.perform_caching = true
    config.action_controller.enable_fragment_cache_logging = true
    config.public_file_server.headers = { "cache-control" => "public, max-age=#{2.days.to_i}" }
  else
    config.action_controller.perform_caching = false
  end

  # Use file_store so cache is shared across web + worker processes
  # (memory_store is per-process, breaks background job → web polling patterns)
  config.cache_store = :file_store, Rails.root.join("tmp/cache")

  # Store uploaded files on S3 (same as production for consistency).
  config.active_storage.service = :amazon

  # Always use :resend delivery method (same as production).
  # Resend Robot shim intercepts Resend API calls in dev and stores locally.
  # RESEND_IN_DEV=1 bin/dev → bypasses shim, sends real emails via Resend API.
  # OPEN_EMAILS=1 bin/dev → also opens HTML preview in browser (like letter_opener).
  config.action_mailer.delivery_method = :resend
  config.action_mailer.raise_delivery_errors = true
  config.action_mailer.deliver_later_queue_name = :realtime
  Rails.application.config.after_initialize do
    ActionMailer::MailDeliveryJob.queue_adapter = :async
  end

  # Make template changes take effect immediately.
  config.action_mailer.perform_caching = false

  # Fallback for background jobs (deliver_later). Overridden per-request in ApplicationController#set_mailer_host.
  # Read PORT from .env directly — ENV["PORT"] is unreliable because:
  # 1. Conductor sets CONDUCTOR_PORT to its internal proxy port (not user-facing)
  # 2. Foreman increments PORT per process type (worker gets PORT+300)
  # The .env PORT is always the user-facing web server port.
  site_config = Rails.application.config_for(:constants).deep_symbolize_keys[:site]
  env_file = Rails.root.join(".env")
  dev_port = if env_file.exist? && (match = env_file.read[/^PORT=(\d+)/, 1])
    match.to_i
  else
    3000
  end
  config.action_mailer.default_url_options = { host: "localhost", port: dev_port, protocol: "http" }
  config.action_mailer.asset_host = "http://localhost:#{dev_port}"

  # Port-scoped session cookie so multiple Conductor workspaces don't conflict
  config.session_store :cookie_store, key: "_garryslist_session_#{dev_port}"

  # Print deprecation notices to the Rails logger.
  config.active_support.deprecation = :log

  # Raise an error on page load if there are pending migrations.
  config.active_record.migration_error = :page_load

  # Highlight code that triggered database queries in logs.
  config.active_record.verbose_query_logs = true

  # Append comments with runtime information tags to SQL queries in logs.
  config.active_record.query_log_tags_enabled = true

  # Highlight code that enqueued background job in logs.
  config.active_job.verbose_enqueue_logs = true

  # Use Solid Queue for background jobs (same as production)
  # Start worker with: bin/rails solid_queue:start
  config.active_job.queue_adapter = :solid_queue
  config.solid_queue.connects_to = { database: { writing: :queue } }

  # Highlight code that triggered redirect in logs.
  config.action_dispatch.verbose_redirect_logs = true

  # Suppress logger output for asset requests.
  config.assets.quiet = true

  # Raises error for missing translations.
  # config.i18n.raise_on_missing_translations = true

  # Annotate rendered view with file names.
  config.action_view.annotate_rendered_view_with_filenames = true

  # Allow Action Cable WebSocket connections in development
  config.action_cable.disable_request_forgery_protection = true

  # Raise error when a before_action's only/except options reference missing actions.
  config.action_controller.raise_on_missing_callback_actions = true

  # Apply autocorrection by RuboCop to files generated by `bin/rails generate`.
  # config.generators.apply_rubocop_autocorrect_after_generate!
end
