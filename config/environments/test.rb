# The test environment is used exclusively to run your application's
# test suite. You never need to work with it otherwise. Remember that
# your test database is "scratch space" for the test suite and is wiped
# and recreated between test runs. Don't rely on the data there!

Rails.application.configure do
  # Settings specified here will take precedence over those in config/application.rb.

  # While tests run files are not watched, reloading is not necessary.
  config.enable_reloading = false

  # Eager loading loads your entire application. When running a single test locally,
  # this is usually not necessary, and can slow down your test suite. However, it's
  # recommended that you enable it in continuous integration systems to ensure eager
  # loading is working properly before deploying your code.
  config.eager_load = ENV["CI"].present?

  # Configure public file server for tests with cache-control for performance.
  config.public_file_server.headers = { "cache-control" => "public, max-age=3600" }

  # Show full error reports.
  config.consider_all_requests_local = true
  config.cache_store = :null_store

  # Render exception templates for rescuable exceptions and raise for other exceptions.
  config.action_dispatch.show_exceptions = :rescuable

  # Disable request forgery protection in test environment.
  config.action_controller.allow_forgery_protection = false

  # Store uploaded files on the local file system in a temporary directory.
  config.active_storage.service = :test

  # Tell Action Mailer not to deliver emails to the real world.
  # The :test delivery method accumulates sent emails in the
  # ActionMailer::Base.deliveries array.
  config.action_mailer.delivery_method = :test

  # Set host to be used by links generated in mailer templates.
  config.action_mailer.default_url_options = { host: "example.com", protocol: "https" }

  # Print deprecation notices to the stderr.
  config.active_support.deprecation = :stderr

  # Raises error for missing translations.
  # config.i18n.raise_on_missing_translations = true

  # Annotate rendered view with file names.
  # config.action_view.annotate_rendered_view_with_filenames = true

  # Raise error when a before_action's only/except options reference missing actions.
  config.action_controller.raise_on_missing_callback_actions = true
end

# AWS SDK fast-fail in tests. Defaults are retry_limit: 3 with exponential
# backoff (~20s/attempt) and http_open_timeout: 15 — a single leaked S3 call
# can wedge a parallel worker for ~3min. The Net::HTTP guard in
# test_helper.rb intentionally lets *.amazonaws.com pass through to preserve
# presigned-URL and stub-via-resource test patterns; this caps the blast
# radius so any leaked S3 call fails in ~3s instead of ~3min.
#
# DO NOT mutate Aws.config from inside a test (e.g., Aws.config.update(...)
# mid-suite). This config is applied ONCE at boot and never restored — a
# test that overwrites these values silently re-enables wedges for every
# subsequent test in the worker. Verified zero existing callers as of this
# PR; if you need to override for a single test, construct a fresh
# Aws::S3::Client.new(retry_limit: ..., http_open_timeout: ...) explicitly
# rather than mutating the global.
Aws.config.update(
  retry_limit:        0,
  http_open_timeout:  1,
  http_read_timeout:  2
)
