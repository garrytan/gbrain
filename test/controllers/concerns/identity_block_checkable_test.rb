require "test_helper"

class IdentityBlockCheckableTest < ActionDispatch::IntegrationTest
  setup do
    IdentityBlock.bust_cache!
    IpBlock.bust_cache!
    DeviceBlock.bust_cache!
    @admin = users(:admin_user)
  end

  teardown do
    IdentityBlock.bust_cache!
    IpBlock.bust_cache!
    DeviceBlock.bust_cache!
  end

  # ─── ApplicationsController#create ───────────────────────────

  test "apply blocks new user matching email identity block" do
    IdentityBlock.create!(value: "badapplicant@evil.com", block_type: :email_block,
      blocked_by: @admin, reason: "Known bad actor")

    assert_difference "User.count", 1 do
      post apply_path, params: { name: "Bad Applicant", email_address: "badapplicant@evil.com", accept_tos: "1" }
    end

    user = User.find_by(email_address: "badapplicant@evil.com")
    assert user.blocked?, "User should be blocked"
    assert_nil user.membership, "No membership should be created"
    assert_redirected_to magic_link_sent_path
  end

  # ─── Name block via ApplicationsController ───────────────────

  test "apply blocks new user matching name identity block" do
    IdentityBlock.create!(value: "evil person", block_type: :name_block,
      blocked_by: @admin, reason: "Troublemaker")

    assert_difference "User.count", 1 do
      post apply_path, params: { name: "Evil Person Jr", email_address: "newevil@example.com", accept_tos: "1" }
    end

    user = User.find_by(email_address: "newevil@example.com")
    assert user.blocked?, "User should be blocked"
    assert_redirected_to magic_link_sent_path
  end

  # ─── MagicLinksController#create ─────────────────────────────

  test "magic link auto-create blocks user matching identity block" do
    IdentityBlock.create!(value: "trap@evil.com", block_type: :email_block,
      blocked_by: @admin, reason: "Email trap")

    post magic_link_path, params: { email_address: "trap@evil.com" }

    user = User.find_by(email_address: "trap@evil.com")
    assert user.blocked?, "Auto-created user should be blocked"
    assert_redirected_to magic_link_sent_path
  end

  # ─── No match passes through ────────────────────────────────

  test "apply with no identity block match proceeds normally" do
    assert_difference "User.count", 1 do
      post apply_path, params: { name: "Clean Applicant", email_address: "clean@example.com", accept_tos: "1" }
    end

    user = User.find_by(email_address: "clean@example.com")
    assert_not user.blocked?, "Clean user should not be blocked"
    assert_not_nil user.membership, "Membership should be created"
    assert_redirected_to magic_link_sent_path
  end
end
