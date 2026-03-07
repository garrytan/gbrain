require "test_helper"

class ClickAttributionTest < ActiveSupport::TestCase
  test "encode produces 16-char base64url string" do
    token = ClickAttribution.encode(123, 456)
    assert_kind_of String, token
    assert_equal 16, token.length
    assert_match(/\A[A-Za-z0-9_-]+\z/, token)
  end

  test "decode roundtrips correctly" do
    token = ClickAttribution.encode(42, 999)
    result = ClickAttribution.decode(token)

    assert_equal 42, result[:user_id]
    assert_equal 999, result[:user_email_id]
  end

  test "decode returns nil for tampered token" do
    token = ClickAttribution.encode(1, 2)
    # Flip a character
    tampered = token[0] == "A" ? "B" + token[1..] : "A" + token[1..]
    assert_nil ClickAttribution.decode(tampered)
  end

  test "decode returns nil for invalid base64" do
    assert_nil ClickAttribution.decode("not-valid-base64!!!")
  end

  test "decode returns nil for empty string" do
    assert_nil ClickAttribution.decode("")
  end

  test "decode returns nil for nil" do
    assert_nil ClickAttribution.decode(nil)
  end

  test "decode returns nil for truncated token" do
    token = ClickAttribution.encode(1, 2)
    assert_nil ClickAttribution.decode(token[0..5])
  end

  test "decode returns nil for too-long token" do
    token = ClickAttribution.encode(1, 2) + "extra"
    assert_nil ClickAttribution.decode(token)
  end

  test "different inputs produce different tokens" do
    t1 = ClickAttribution.encode(1, 1)
    t2 = ClickAttribution.encode(1, 2)
    t3 = ClickAttribution.encode(2, 1)

    assert_not_equal t1, t2
    assert_not_equal t1, t3
    assert_not_equal t2, t3
  end

  test "encode handles large IDs" do
    token = ClickAttribution.encode(2_000_000_000, 2_000_000_000)
    result = ClickAttribution.decode(token)
    assert_equal 2_000_000_000, result[:user_id]
    assert_equal 2_000_000_000, result[:user_email_id]
  end
end
