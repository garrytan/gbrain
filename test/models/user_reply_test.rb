require "test_helper"

class UserReplyTest < ActiveSupport::TestCase
  # ─── other_recipients ─────────────────────────────────────

  test "other_recipients filters garryslist addresses from TO and CC" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: ["reply@garryslist.org", "alice@example.com"],
      cc_addresses: ["bob@example.com", "team@garryslist.org"]
    )
    assert_equal ["alice@example.com", "bob@example.com"], reply.other_recipients
  end

  test "other_recipients always excludes from_email (sender)" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: ["sender@example.com", "alice@example.com"],
      cc_addresses: ["bob@example.com"]
    )
    result = reply.other_recipients
    assert_includes result, "alice@example.com"
    assert_includes result, "bob@example.com"
    refute_includes result, "sender@example.com"
  end

  test "other_recipients handles nil to_addresses and cc_addresses" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: nil,
      cc_addresses: nil
    )
    assert_equal [], reply.other_recipients
  end

  test "other_recipients deduplicates case-insensitively" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: ["Alice@Example.com"],
      cc_addresses: ["alice@example.com"]
    )
    assert_equal 1, reply.other_recipients.size
  end

  test "other_recipients excludes sender even when in both TO and CC" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: ["sender@example.com", "alice@example.com"],
      cc_addresses: ["Sender@Example.com", "bob@example.com"]
    )
    result = reply.other_recipients
    assert_equal 2, result.size
    refute result.any? { |a| a.downcase == "sender@example.com" }
  end

  test "other_recipients handles empty arrays" do
    reply = UserReply.new(
      from_email: "sender@example.com",
      to_addresses: [],
      cc_addresses: []
    )
    assert_equal [], reply.other_recipients
  end

  test "other_recipients handles nil from_email" do
    reply = UserReply.new(
      from_email: nil,
      to_addresses: ["alice@example.com"],
      cc_addresses: ["bob@example.com"]
    )
    assert_equal ["alice@example.com", "bob@example.com"], reply.other_recipients
  end
end
