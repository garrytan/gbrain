# frozen_string_literal: true

# Resend Robot: dev-mode Resend API shim.
#
# In development (without RESEND_IN_DEV=1), monkey-patches Resend gem methods
# to store emails locally instead of calling the real API. Production code
# runs unchanged — same Resend::Mailer, same webhook controller, same pipeline.
#
# Bypass: RESEND_IN_DEV=1 bin/dev → sends real emails via Resend API.
#
if Rails.env.development? && ENV["RESEND_IN_DEV"] != "1"
  require "robot_letter"
  require "robot_letter/shim"

  Rails.application.config.after_initialize do
    # Set dummy key AFTER resend.rb initializer (which may set nil from missing credentials).
    # Resend::Mailer#initialize raises without an api_key.
    Resend.api_key ||= "rl_dev_dummy_key"

    RobotLetter::Shim.install!
  end
end
