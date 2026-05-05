# frozen_string_literal: true

require "test_helper"

# Pins which gate strategy each outlet returns under each environment.
# Drift here is dangerous — staging accidentally flipping to nil
# (no gate) re-exposes pre-launch surfaces; production accidentally
# getting AdminOnly takes the public site offline. Lock it down.
class OutletsHostedGateTest < ActiveSupport::TestCase
  # ── Outlets::GarrysList ──────────────────────────────────

  test "GarrysList in staging returns AdminOnly" do
    with_env("staging") do
      assert_instance_of Outlets::Gates::AdminOnly, Outlets::GarrysList.gate
    end
  end

  test "GarrysList in production returns nil (open)" do
    with_env("production") do
      assert_nil Outlets::GarrysList.gate
    end
  end

  test "GarrysList in development returns nil (open)" do
    with_env("development") do
      assert_nil Outlets::GarrysList.gate
    end
  end

  # ── Outlets::RootAccess ──────────────────────────────────

  test "RootAccess in production returns SharedPassword with the hardcoded code" do
    with_env("production") do
      gate = Outlets::RootAccess.gate
      assert_instance_of Outlets::Gates::SharedPassword, gate
      assert_equal "ycombo", gate.code
      assert_equal "Root Access", gate.headline
    end
  end

  test "RootAccess in staging returns SharedPassword with the hardcoded code" do
    with_env("staging") do
      gate = Outlets::RootAccess.gate
      assert_instance_of Outlets::Gates::SharedPassword, gate
      assert_equal "ycombo", gate.code
      assert_equal "Root Access (staging)", gate.headline
    end
  end

  test "RootAccess in development returns nil (open)" do
    with_env("development") do
      assert_nil Outlets::RootAccess.gate
    end
  end

  # ── Contract: every registered outlet MUST define #gate ──
  #
  # Outlets::Hosted no longer supplies a default gate. A future outlet
  # added without `def gate` would NoMethodError on the first request.
  # Catch the omission at CI time, not at request time.

  test "every outlet in Outlets::Hosted.all defines #gate" do
    missing = Outlets::Hosted.all.reject { |o| o.respond_to?(:gate) }
    assert_empty missing,
      "These outlets are missing a `def gate` method: #{missing.map(&:name).inspect}"
  end

  test "every outlet's #gate returns nil or an Outlets::Gates::Base in every defined env" do
    # Enumerate envs from `config/environments/*.rb` so a future
    # env (preview, review-app, canary) is automatically covered —
    # otherwise a `case Rails.env` outlet that doesn't list it
    # silently falls through to nil and leaves the outlet open.
    envs = Dir[Rails.root.join("config/environments/*.rb")].map { |f| File.basename(f, ".rb") }
    refute_empty envs, "expected to enumerate env files in config/environments/"

    envs.each do |env|
      with_env(env) do
        Outlets::Hosted.all.each do |outlet|
          gate = outlet.gate
          next if gate.nil?
          assert_kind_of Outlets::Gates::Base, gate,
            "#{outlet.name}#gate returned #{gate.class} in #{env} — must be nil or an Outlets::Gates::Base subclass"
        end
      end
    end
  end

  private

  # Stub Rails.env to a fresh StringInquirer so both `case Rails.env`
  # and `Rails.env.staging?` predicates see the target environment.
  def with_env(name)
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new(name))
    yield
  ensure
    Rails.unstub(:env)
  end
end
