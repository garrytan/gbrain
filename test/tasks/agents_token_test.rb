# frozen_string_literal: true

require "test_helper"
require "rake"

# Pins the agents:token rake task contract:
# - any existing User + valid email → prints a token that resolves back
# - missing User                    → aborts
# - missing/blank arg               → aborts
#
# The token only opens the outlet gate — it doesn't grant any user
# capability — so the rake task doesn't validate admin/blocked status.
# Trust root is shell access on the box; if the operator can `bin/rails`
# they can already do anything an admin can.
class AgentsTokenTest < ActiveSupport::TestCase
  TASK = "agents:token".freeze

  setup do
    Rails.application.load_tasks unless Rake::Task.task_defined?(TASK)
    Rake::Task[TASK].reenable
  end

  test "prints a token that resolves to the admin user" do
    admin = users(:admin_user)
    out, _err = capture_io { Rake::Task[TASK].invoke(admin.email_address) }
    token = out.strip.lines.last.to_s.strip
    assert token.present?, "expected a token on stdout, got: #{out.inspect}"
    assert_equal admin.id, User.find_by_token_for(:agent_session, token).id
  end

  test "mints for non-admin users too — token only opens the gate" do
    member = users(:regular_user)
    out, _err = capture_io { Rake::Task[TASK].invoke(member.email_address) }
    token = out.strip.lines.last.to_s.strip
    assert token.present?
    assert_equal member.id, User.find_by_token_for(:agent_session, token).id
  end

  test "aborts when no user matches the email" do
    assert_raises(SystemExit) do
      capture_io { Rake::Task[TASK].invoke("ghost@example.com") }
    end
  end

  test "aborts when no email is given" do
    assert_raises(SystemExit) do
      capture_io { Rake::Task[TASK].invoke("") }
    end
  end

  test "lowercases and strips the email arg" do
    admin = users(:admin_user)
    out, _err = capture_io { Rake::Task[TASK].invoke("  #{admin.email_address.upcase}  ") }
    token = out.strip.lines.last.to_s.strip
    assert token.present?
    assert_equal admin.id, User.find_by_token_for(:agent_session, token).id
  end

  test "writes an audit-trail line on every successful mint" do
    admin = users(:admin_user)
    log = StringIO.new
    Rails.stubs(:logger).returns(ActiveSupport::Logger.new(log))

    capture_io { Rake::Task[TASK].invoke(admin.email_address) }

    assert_match(/\[agent_session_mint\]/, log.string)
    assert_match(/target=#{Regexp.escape(admin.email_address)}/, log.string)
  ensure
    Rails.unstub(:logger)
  end
end
