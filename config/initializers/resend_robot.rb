# frozen_string_literal: true

# Configure Resend Robot (dev-mode Resend API shim).
# The gem auto-installs shims and routes — only app-specific config goes here.
#
# Run `bin/rails generate resend_robot:install` to regenerate this file.
if defined?(ResendRobot)
  ResendRobot.configure do |config|
    # Domain for inbound email simulation.
    config.reply_domain = AppConstants.reply_domain

    # Path where inbound webhook POSTs are sent (default: "/webhooks/resend")
    # config.webhook_path = "/webhooks/resend"

    # Port for localhost webhook POST and browser open (auto-detected from
    # action_mailer.default_url_options[:port], fallback: 3000)
    # config.dev_port = 3000

    # Auto-open emails in the browser when sent (default: true)
    # config.open_in_browser = true

    # URL path for the web UI (default: "/dev/email")
    # config.mount_path = "/dev/email"

    # Storage path for JSON email files (default: tmp/resend_robot)
    # config.storage_path = Rails.root.join("tmp/resend_robot")
  end
end
