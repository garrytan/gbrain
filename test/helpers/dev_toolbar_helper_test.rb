# frozen_string_literal: true

require "test_helper"

# Pins the contract on `DevToolbarHelper.enabled?` (the env-only check
# used at boot time when no request exists).
#
# The toolbar exposes one-click admin login. It leaked into staging once
# because the helper honored `ENV["DEV_TOOLBAR"]` in any env. The env-var
# override is now permanently gone; only `Rails.env.development?` enables
# the toolbar at all, and the runtime layers add a `request.local?` check.
class DevToolbarHelperTest < ActiveSupport::TestCase
  def with_env(rails_env:, dev_toolbar: nil)
    original_env = Rails.env
    original_dev = ENV["DEV_TOOLBAR"]
    Rails.env = rails_env
    if dev_toolbar.nil?
      ENV.delete("DEV_TOOLBAR")
    else
      ENV["DEV_TOOLBAR"] = dev_toolbar
    end
    yield
  ensure
    Rails.env = original_env
    if original_dev.nil?
      ENV.delete("DEV_TOOLBAR")
    else
      ENV["DEV_TOOLBAR"] = original_dev
    end
  end

  test "enabled? is true in development" do
    with_env(rails_env: "development") { assert DevToolbarHelper.enabled? }
  end

  test "enabled? is false in production" do
    with_env(rails_env: "production") { refute DevToolbarHelper.enabled? }
  end

  test "enabled? is false in staging" do
    with_env(rails_env: "staging") { refute DevToolbarHelper.enabled? }
  end

  test "enabled? is false in test (toolbar is for real dev only)" do
    with_env(rails_env: "test") { refute DevToolbarHelper.enabled? }
  end

  # The original regression that motivated this whole pin. A leaked
  # DEV_TOOLBAR Fly secret on staging enabled the toolbar in a
  # production-class env. The env var must never override the env check
  # again — anywhere.
  test "enabled? is false in staging EVEN WITH DEV_TOOLBAR=1 set" do
    with_env(rails_env: "staging", dev_toolbar: "1") do
      refute DevToolbarHelper.enabled?
    end
  end

  test "enabled? is false in production EVEN WITH DEV_TOOLBAR=true set" do
    with_env(rails_env: "production", dev_toolbar: "true") do
      refute DevToolbarHelper.enabled?
    end
  end

  test "enabled? is false in test EVEN WITH DEV_TOOLBAR=1 set" do
    with_env(rails_env: "test", dev_toolbar: "1") do
      refute DevToolbarHelper.enabled?,
        "DEV_TOOLBAR is permanently retired — must not enable toolbar in test"
    end
  end
end
