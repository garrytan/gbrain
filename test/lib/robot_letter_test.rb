require "test_helper"
require "robot_letter"
require "robot_letter/shim"

class RobotLetterTest < ActiveSupport::TestCase
  setup do
    # Isolate per-worker to avoid parallel test race conditions
    RobotLetter.base_dir = Rails.root.join("tmp/test_robot_letter_#{Process.pid}")
    RobotLetter.clear!
  end

  teardown do
    RobotLetter.clear!
    FileUtils.rm_rf(Rails.root.join("tmp/test_robot_letter_#{Process.pid}"))
    RobotLetter.base_dir = nil
  end

  # ─── store_outbound ───

  test "store_outbound writes JSON and returns id with symbol keys" do
    params = { from: "garry@garryslist.org", to: ["alice@example.com"], subject: "Hello", html: "<p>Hi</p>" }
    result = RobotLetter.store_outbound(params)

    assert result[:id].start_with?("rl_")
    assert_nil result[:error], "Response must not include :error key"

    email = RobotLetter.find_outbound(result[:id])
    assert_equal "alice@example.com", email[:to].first
    assert_equal "Hello", email[:subject]
    assert_equal "<p>Hi</p>", email[:html]
  end

  # ─── store_inbound + fetch_inbound ───

  test "store_inbound and fetch_inbound round-trip" do
    email_id = "rl_inbound_abc12345"
    data = { id: email_id, from: "alice@example.com", text: "Thanks!" }

    RobotLetter.store_inbound(email_id, data)
    result = RobotLetter.fetch_inbound(email_id)

    assert_equal email_id, result[:id]
    assert_equal "alice@example.com", result[:from]
    assert_equal "Thanks!", result[:text]
  end

  test "fetch_inbound returns nil for missing email" do
    assert_nil RobotLetter.fetch_inbound("nonexistent")
  end

  # ─── list_outbound ───

  test "list_outbound returns newest first and respects limit" do
    3.times do |i|
      RobotLetter.store_outbound(from: "test@test.com", to: ["r#{i}@test.com"], subject: "Email #{i}")
      sleep 0.01 # ensure distinct timestamps in filenames
    end

    emails = RobotLetter.list_outbound(limit: 2)
    assert_equal 2, emails.length
    # Newest first (sorted by filename desc, which includes timestamp)
    assert emails.first[:sent_at] >= emails.last[:sent_at]
  end

  # ─── find_outbound ───

  test "find_outbound returns email by id" do
    result = RobotLetter.store_outbound(from: "garry@garryslist.org", to: ["bob@test.com"], subject: "Find me")
    email = RobotLetter.find_outbound(result[:id])

    assert_equal "Find me", email[:subject]
    assert_equal result[:id], email[:id]
  end

  test "find_outbound returns nil for missing id" do
    assert_nil RobotLetter.find_outbound("rl_nonexistent")
  end

  # ─── clear! ───

  test "clear! removes all stored emails" do
    RobotLetter.store_outbound(from: "test@test.com", to: ["r@test.com"], subject: "Delete me")
    RobotLetter.store_inbound("rl_inbound_dead0001", { id: "rl_inbound_dead0001" })

    RobotLetter.clear!

    assert_equal 0, RobotLetter.list_outbound.length
    assert_nil RobotLetter.fetch_inbound("rl_inbound_dead0001")
  end

  # ─── Shim.install! ───

  test "Shim.install! replaces Resend class methods" do
    # Save originals
    original_send = Resend::Emails.method(:send)
    original_batch = Resend::Batch.method(:send)
    original_verify = Resend::Webhooks.method(:verify)

    begin
      RobotLetter::Shim.install!

      # Verify Emails.send is shimmed (stores outbound)
      result = Resend::Emails.send({ from: "test@test.com", to: ["bob@test.com"], subject: "Shimmed" })
      assert result[:id].start_with?("rl_"), "Shimmed Emails.send should return rl_ prefixed ID"

      # Verify Batch.send is shimmed
      batch_result = Resend::Batch.send([{ from: "test@test.com", to: ["bob@test.com"], subject: "Batch" }])
      assert batch_result[:data].is_a?(Array), "Shimmed Batch.send should return { data: [...] }"

      # Verify Webhooks.verify is shimmed
      assert_equal true, Resend::Webhooks.verify(payload: "test", headers: {}, webhook_secret: "test")
    ensure
      # Restore originals
      Resend::Emails.define_singleton_method(:send, original_send)
      Resend::Batch.define_singleton_method(:send, original_batch)
      Resend::Webhooks.define_singleton_method(:verify, original_verify)
    end
  end

  # ─── ensure_reply_domain ───

  test "ensure_reply_domain generates cold address when to is blank" do
    result = RobotLetter.send(:ensure_reply_domain, nil, "reply.garryslist.org")
    assert_match(/cold-\h+@reply\.garryslist\.org/, result)
  end

  test "ensure_reply_domain passes through when to matches reply domain" do
    result = RobotLetter.send(:ensure_reply_domain, "email-42@reply.garryslist.org", "reply.garryslist.org")
    assert_equal "email-42@reply.garryslist.org", result
  end

  test "ensure_reply_domain prepends cold address when to doesn't match" do
    result = RobotLetter.send(:ensure_reply_domain, "hello@garryslist.org", "reply.garryslist.org")
    assert result.is_a?(Array)
    assert_match(/cold-\h+@reply\.garryslist\.org/, result.first)
    assert_equal "hello@garryslist.org", result.last
  end
end
