# frozen_string_literal: true

require "test_helper"

# Staging machines must be configured identically to production machines —
# the only intentional difference is machine *count*, scaled via `fly scale count`.
# Drift between fly.toml and fly.staging.toml has caused production-shaped
# bugs to slip through staging (see RUBY-RAILS-10P: staging worker had
# DB_POOL=10 vs prod's 20, masking pool exhaustion under prod-like load).
#
# This test fails on any drift outside the small allowlist below.
class FlyConfigParityTest < ActiveSupport::TestCase
  PROD_PATH    = Rails.root.join("fly.toml")
  STAGING_PATH = Rails.root.join("fly.staging.toml")

  # Lines that legitimately differ between the two configs.
  # If you need to add to this list, justify it in a comment AND verify the
  # difference doesn't change runtime behavior in a way that hides bugs.
  ALLOWED_PROD_ONLY = [
    "# fly.toml - Fly.io deployment configuration for Garry's List",
    "# See https://fly.io/docs/reference/configuration/ for information about how to use this file.",
    "app = 'garryslist'",
  ].freeze

  ALLOWED_STAGING_ONLY = [
    "# fly.staging.toml - Fly.io deployment configuration for Garry's List STAGING",
    "# Deploy with: bin/deploy-staging",
    "#",
    "# IMPORTANT: This file MUST stay structurally identical to fly.toml.",
    "# Per-VM/per-process config is mirrored so staging stress-tests real prod behavior.",
    "# Allowed differences: header comment, app name, RAILS_ENV.",
    "# Enforced by test/lint/fly_config_parity_test.rb.",
    "app = 'garryslist-staging'",
    "  RAILS_ENV = 'staging'",
  ].freeze

  test "fly.toml and fly.staging.toml are identical except for app name and RAILS_ENV" do
    prod    = File.readlines(PROD_PATH,    chomp: true)
    staging = File.readlines(STAGING_PATH, chomp: true)

    prod_filtered    = prod    - ALLOWED_PROD_ONLY
    staging_filtered = staging - ALLOWED_STAGING_ONLY

    only_in_prod    = prod_filtered    - staging_filtered
    only_in_staging = staging_filtered - prod_filtered

    message = +"fly.toml / fly.staging.toml drift detected.\n"
    message << "Lines only in fly.toml:\n  #{only_in_prod.join("\n  ")}\n"    if only_in_prod.any?
    message << "Lines only in fly.staging.toml:\n  #{only_in_staging.join("\n  ")}\n" if only_in_staging.any?
    message << "If the difference is intentional, add the line to ALLOWED_PROD_ONLY or ALLOWED_STAGING_ONLY with a justification.\n"

    assert only_in_prod.empty? && only_in_staging.empty?, message
  end
end
