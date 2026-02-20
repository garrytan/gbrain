require "test_helper"

class DiscoveredUserSignupTest < ActionDispatch::IntegrationTest
  setup do
    Rails.application.config.prelaunch_mode = false
  end

  teardown do
    Rails.application.config.prelaunch_mode = false
  end

  # ─── Discovered user upgrade via password set ─────────────

  test "discovered user setting password clears discovered flags" do
    discovered = ContactDiscoveryService.find_or_discover("disc-upgrade@example.com", source: "inbox_cc")
    assert discovered.discovered?
    assert_equal "off", discovered.email_frequency
    assert discovered.force_password_reset?

    # Discovered users have a random password, so clear it to simulate magic link flow
    discovered.update_column(:password_digest, nil)

    # Login via magic link
    token = discovered.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    # Set password (no current_password needed since force_password_reset)
    patch update_password_account_path, params: {
      user: { password: "newpassword123" }
    }

    assert_redirected_to root_path

    discovered.reload
    assert_nil discovered.discovered_via
    assert_nil discovered.discovered_at
    assert_equal false, discovered.force_password_reset
    assert_equal User::DEFAULT_EMAIL_FREQUENCY, discovered.email_frequency
    assert discovered.authenticate("newpassword123")
  end

  test "discovered user keeps memories after upgrading" do
    discovered = ContactDiscoveryService.find_or_discover("disc-mem-keep@example.com", source: "inbox_cc")
    discovered.update_column(:password_digest, nil)

    # Pre-existing memory
    discovered.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Lives in Oakland",
      confidence: 70
    )

    token = discovered.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    patch update_password_account_path, params: {
      user: { password: "keepmymemories" }
    }

    discovered.reload
    assert_nil discovered.discovered_via
    assert_equal 1, discovered.memories.count
    assert_equal "Lives in Oakland", discovered.memories.first.content
  end

  test "real user password change does not affect discovered flags" do
    user = users(:verified_user)
    assert_nil user.discovered_via

    sign_in_as user

    patch update_password_account_path, params: {
      current_password: "password",
      user: { password: "newpassword789", password_confirmation: "newpassword789" }
    }

    assert_redirected_to account_path
    user.reload
    assert_nil user.discovered_via
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
