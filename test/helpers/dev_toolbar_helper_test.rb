# frozen_string_literal: true

require "test_helper"

# Pins the contract on `DevToolbarHelper.enabled?` (the env-only check
# used at boot time when no request exists).
#
# The toolbar exposes one-click admin login. It leaked into staging once
# because the helper honored `ENV["DEV_TOOLBAR"]` in any env. The env-var
# override is now permanently gone; only `Rails.env.development?` or
# `Rails.env.test?` enables the toolbar (test is required so the e2e
# suite can exercise dev-toolbar.spec.ts), and the runtime layers add a
# `request.local?` check on top.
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

  # Test env must enable the toolbar so the Playwright suite can exercise
  # the toolbar UI itself (test/e2e/dev-toolbar.spec.ts) and the admin
  # layout CSS hooks it injects (test/e2e/admin-layout.spec.ts). The
  # request-locality layer (`request.local?`) still applies at runtime,
  # so a CI test runner reachable on a real network address would not
  # render the toolbar to non-localhost clients.
  test "enabled? is true in test (so the e2e suite can exercise the toolbar)" do
    with_env(rails_env: "test") { assert DevToolbarHelper.enabled? }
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

  # Belt-and-suspenders: the env-var escape hatch is permanently retired.
  # Setting DEV_TOOLBAR in test must not change the answer (it's already
  # true on Rails.env grounds), and the prior staging/production tests
  # cover that DEV_TOOLBAR can't unlock prod-class envs.
  test "enabled? in test ignores DEV_TOOLBAR (env var is retired)" do
    with_env(rails_env: "test", dev_toolbar: "1") do
      assert DevToolbarHelper.enabled?
    end
    with_env(rails_env: "test") do
      assert DevToolbarHelper.enabled?
    end
  end
end
