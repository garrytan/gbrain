#!/usr/bin/env ruby
# Load minimal fixtures for E2E tests.
# Called by bin/e2e via: RAILS_ENV=test bin/rails runner bin/e2e-load-fixtures.rb
#
# Rails 8.1 validates ALL foreign keys after fixture insertion. When loading a
# subset of fixtures, this fails because some FK targets aren't loaded.
# We skip that validation here — the full test suite covers FK integrity.

require "active_record/fixtures"

# Skip Rails 8.1 FK validation (only safe for partial fixture loads)
ActiveRecord::FixtureSet.define_singleton_method(:check_all_foreign_keys_valid!) { |*| nil }

fixture_path = Rails.root.join("test/fixtures")

fixtures_to_load = %w[
  users
  sessions
  memberships
  newsrooms
  newsroom_memberships
  posts
  permaslugs
  feature_flags
  channels
  social_connections
  digest_runs
  user_replies
  user_emails
  chat_conversations
  chat_messages
  writing_voices
  content_bundles
  content_sources
  content_bundle_items
  draft_comments
  applicant_screenings
]

fixtures_to_load.select! { |f| File.exist?(fixture_path.join("#{f}.yml")) }

# Truncate tables first to avoid stale data
conn = ActiveRecord::Base.connection

# Tables that accumulate data between E2E runs but don't have fixture files.
# Without explicit truncation, stale rows from crashed/previous runs cause flaky tests.
extra_tables_to_truncate = %w[comments admin_audit_events chat_conversations chat_messages draft_comments identity_blocks]

conn.disable_referential_integrity do
  (fixtures_to_load + extra_tables_to_truncate).each do |table|
    conn.execute("TRUNCATE TABLE #{conn.quote_table_name(table)} CASCADE")
  end
end

ActiveRecord::FixtureSet.create_fixtures(fixture_path, fixtures_to_load)
puts "Loaded #{fixtures_to_load.size} fixture files: #{fixtures_to_load.join(', ')}"
