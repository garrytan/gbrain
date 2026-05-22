require_relative "boot"

require "rails/all"

# Require the gems listed in Gemfile, including any gems
# you've limited to :test, :development, or :production.
Bundler.require(*Rails.groups)

module Garryslist
  class Application < Rails::Application
    # Initialize configuration defaults for originally generated Rails version.
    config.load_defaults 8.1

    # Fiber-scoped execution state required for Falcon web server.
    # Each fiber gets its own CurrentAttributes, connection lease, etc.
    # Harmless for threaded SolidQueue workers (each thread has a unique main fiber).
    config.active_support.isolation_level = :fiber

    # Please, add to the `ignore` list any other `lib` subdirectories that do
    # not contain `.rb` files, or that should not be reloaded or eager loaded.
    # Common ones are `templates`, `generators`, or `middleware`, for example.
    config.autoload_lib(ignore: %w[assets tasks rubocop])

    # Configuration for the application, engines, and railties goes here.
    #
    # These settings can be overridden in specific environments using the files
    # in config/environments, which are processed later.
    #
    # config.time_zone = "Central Time (US & Canada)"
    # config.eager_load_paths << Rails.root.join("extras")
    # Map app/outlets/ → Outlets:: namespace (so app/outlets/garrys_list.rb → Outlets::GarrysList)
    initializer "outlets.autoload", before: :set_autoload_paths do
      module ::Outlets; end
      Rails.autoloaders.main.push_dir(Rails.root.join("app/outlets"), namespace: Outlets)
    end

    # Route ActionMailer deliver_later to the critical queue so magic link
    # login emails, password resets, and event confirmations are never blocked
    # by background jobs.
    config.action_mailer.deliver_later_queue_name = :realtime

    # Use ImageMagick (mini_magick) instead of vips for image processing
    # vips has dependency issues with libhdf5 on macOS
    config.active_storage.variant_processor = :mini_magick

    # Use structure.sql instead of schema.rb so Postgres-specific objects
    # (functions, triggers, custom indexes) are preserved in test databases.
    config.active_record.schema_format = :sql

    # Deterministic structure.sql output — prevents cosmetic diffs from
    # column ordering and schema_migrations value ordering across PG versions.
    config.activerecord_clean_db_structure.order_column_definitions = true
    config.activerecord_clean_db_structure.order_schema_migrations_values = true

    # secret_key_base rotation: when a vault contains `previous_secret_key_base`,
    # accept tokens signed under the old key during the rotation window. Covers
    # magic links, unsubscribe tokens, RSVP/waitlist tokens, draft_review tokens,
    # signed GlobalIDs, ActiveStorage signed URLs, etc. Cookies/sessions are not
    # rotated — users will re-login. Removal deadline tracked in MAINTENANCE.md.
    #
    # MUST be `before_initialize`, not `after_initialize` and not a regular
    # initializer file: `active_record/token_for` (used by `generate_token_for`)
    # builds its message verifier during eager loading in production, which
    # locks the rotation config before later hooks run. Anything later than
    # `before_initialize` will raise "Cannot change ActiveSupport::MessageVerifiers
    # configuration after it has already been applied" at boot.
    config.before_initialize do |app|
      prev = app.credentials.previous_secret_key_base
      app.message_verifiers.rotate(secret_key_base: prev) if prev.present?
    end

    # Security headers (middleware-level, covers all responses)
    config.action_dispatch.default_headers.merge!(
      "X-Content-Type-Options" => "nosniff",
      "X-Frame-Options" => "SAMEORIGIN",
      "Referrer-Policy" => "strict-origin-when-cross-origin",
      "Permissions-Policy" => "camera=(), microphone=(), geolocation=()"
    )

    # Route exceptions through the app's own routes so ErrorsController
    # can render outlet-aware error pages (RA gets its 8-bit treatment,
    # GL gets the standard treatment) for 404 / 422 / 429 / 500. Without
    # this, Rails would serve `public/<status>.html` statically — same
    # page on every host, ignoring branding. Those statics have been
    # deleted; if ErrorsController itself blows up (DB down, etc.) the
    # user gets Rails' minimal text fallback.
    config.exceptions_app = ->(env) { Rails.application.routes.call(env) }
  end
end
