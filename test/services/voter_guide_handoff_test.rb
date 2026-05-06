require "test_helper"

class VoterGuideHandoffTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "encode + decode round-trip returns the same user" do
    token = VoterGuideHandoff.encode(@user)
    assert token.present?
    assert_equal @user, VoterGuideHandoff.decode(token)
  end

  test "encode returns nil for nil user" do
    assert_nil VoterGuideHandoff.encode(nil)
  end

  test "decode returns nil for blank token" do
    assert_nil VoterGuideHandoff.decode(nil)
    assert_nil VoterGuideHandoff.decode("")
  end

  test "decode returns nil for tampered token" do
    token = VoterGuideHandoff.encode(@user)
    tampered = token[0..-3] + "xx"
    assert_nil VoterGuideHandoff.decode(tampered)
  end

  test "decode returns nil for expired token" do
    token = VoterGuideHandoff.encode(@user)
    travel VoterGuideHandoff::TTL + 1.minute do
      assert_nil VoterGuideHandoff.decode(token)
    end
  end

  test "decode returns nil if user no longer exists" do
    token = Rails.application
      .message_verifier(:voter_guide_handoff)
      .generate({ user_id: 0 }, expires_in: 10.minutes, purpose: :voter_guide_handoff)
    assert_nil VoterGuideHandoff.decode(token)
  end

  test "decode rejects tokens generated with a different purpose" do
    payload = { user_id: @user.id }
    other_purpose_token = Rails.application
      .message_verifier(:voter_guide_handoff)
      .generate(payload, expires_in: 10.minutes, purpose: :something_else)
    assert_nil VoterGuideHandoff.decode(other_purpose_token)
  end
end
