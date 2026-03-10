require "test_helper"

class OauthControllerTest < ActionDispatch::IntegrationTest
  # ─── Helpers ──────────────────────────────────────────────

  private

  # Stubs OAuth client + Google userinfo API for callback tests.
  def stub_google_oauth_for_callback(user_info:)
    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    # Stub Net::HTTP.start for the Bearer-token userinfo request
    stub_response = stub(body: user_info.to_json)
    Net::HTTP.stubs(:start).returns(stub_response)
  end

  # Sets OAuth state in session by hitting the google action.
  # Returns the state value that was stored, captured via authorize_url spy.
  # Pass accept_tos: false to simulate login page flow (no TOS param).
  def set_oauth_state!(accept_tos: true)
    captured_state = nil

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:authorize_url).with { |opts|
      captured_state = opts[:state]
      true
    }.returns("https://accounts.google.com/o/oauth2/auth?state=placeholder")

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    params = accept_tos ? { accept_tos: "1" } : {}
    get oauth_google_path, params: params
    assert_response :redirect
    assert captured_state.present?, "OAuth state should be generated"
    captured_state
  end

  public

  # ─── Google OAuth state parameter (CSRF protection) ──────

  test "google action stores state and passes to authorize_url" do
    state = set_oauth_state!
    assert_equal 64, state.length, "State should be 32 hex bytes"
  end

  test "google callback rejects missing state parameter" do
    # Hit callback without ever setting state in session
    get oauth_google_callback_path, params: { code: "fake-auth-code" }

    assert_redirected_to new_session_path
    assert_match "invalid state", flash[:alert]
  end

  test "google callback rejects wrong state parameter" do
    set_oauth_state!

    stub_google_oauth_for_callback(user_info: { "id" => "g1", "email" => "x@x.com", "name" => "X" })
    get oauth_google_callback_path, params: { code: "fake-auth-code", state: "wrong-state-value" }

    assert_redirected_to new_session_path
    assert_match "invalid state", flash[:alert]
  end

  # ─── Google OAuth callback (with valid state) ─────────────

  test "google action initiates OAuth without accept_tos param" do
    state = set_oauth_state!(accept_tos: false)
    assert_equal 64, state.length, "Should still generate state and redirect to Google"
  end

  test "google callback for returning user via login page (no accept_tos) redirects to root" do
    user = users(:regular_user)
    user.create_membership!(status: "draft") unless user.membership

    state = set_oauth_state!(accept_tos: false)
    stub_google_oauth_for_callback(user_info: { "id" => "google_login", "email" => user.email_address, "name" => user.name })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    assert_redirected_to root_url
  end

  test "google callback for new user without accept_tos does not stamp accepted_tos_at" do
    state = set_oauth_state!(accept_tos: false)
    stub_google_oauth_for_callback(user_info: { "id" => "google_no_tos", "email" => "notos@google.com", "name" => "No TOS User" })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    user = User.find_by(email_address: "notos@google.com")
    assert_not_nil user, "User should be created"
    assert_nil user.accepted_tos_at, "accepted_tos_at should NOT be set without TOS acceptance"
    assert_redirected_to membership_path
  end

  test "google callback redirects new user to membership path" do
    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google123", "email" => "newgoogle@example.com", "name" => "New Google User" })

    assert_difference "User.count", 1 do
      get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }
    end

    assert_redirected_to membership_path
  end

  test "google callback redirects existing user with membership to default path" do
    user = users(:regular_user)
    user.create_membership!(status: "draft") unless user.membership

    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google456", "email" => user.email_address, "name" => user.name })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    assert_redirected_to root_url
  end

  test "google callback sets accepted_tos_at for new user" do
    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google_tos", "email" => "tos@google.com", "name" => "TOS User" })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    user = User.find_by(email_address: "tos@google.com")
    assert_not_nil user.accepted_tos_at
  end

  test "google callback sets email_verified_at for new user" do
    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google789", "email" => "verified@google.com", "name" => "Verified User" })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    user = User.find_by(email_address: "verified@google.com")
    assert_not_nil user.email_verified_at
  end

  test "google callback does not overwrite existing email_verified_at" do
    user = users(:regular_user)
    original_time = 3.days.ago
    user.update!(email_verified_at: original_time)

    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google456", "email" => user.email_address, "name" => user.name })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    assert_in_delta original_time, user.reload.email_verified_at, 1.second
  end

  # ─── Discovered user unification via OAuth ────────────────

  test "google callback clears discovered flags for discovered user" do
    discovered = ContactDiscoveryService.find_or_discover("oauth-disc@example.com", source: "inbox_cc")
    assert discovered.discovered?
    assert_equal "off", discovered.email_frequency

    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google_disc_1", "email" => "oauth-disc@example.com", "name" => "OAuth Discovered" })

    assert_no_difference "User.count" do
      get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }
    end

    discovered.reload
    assert_nil discovered.discovered_via
    assert_nil discovered.discovered_at
    assert_equal false, discovered.force_password_reset
    assert_equal User::DEFAULT_EMAIL_FREQUENCY, discovered.email_frequency
    assert_equal "google", discovered.provider
  end

  test "google callback handles error param" do
    get oauth_google_callback_path, params: { error: "access_denied" }

    assert_redirected_to new_session_path
    assert_match "Google authentication failed", flash[:alert]
  end

  # ─── Account creation channel ──────────────────────────────

  test "google callback sets account_creation_channel to apply when accept_tos present" do
    state = set_oauth_state!(accept_tos: true)
    stub_google_oauth_for_callback(user_info: { "id" => "google_ch_apply", "email" => "channel-apply@google.com", "name" => "Apply User" })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    user = User.find_by(email_address: "channel-apply@google.com")
    assert_equal "apply", user.signup_metadata["account_creation_channel"]
  end

  test "google callback sets account_creation_channel to login when no accept_tos" do
    state = set_oauth_state!(accept_tos: false)
    stub_google_oauth_for_callback(user_info: { "id" => "google_ch_login", "email" => "channel-login@google.com", "name" => "Login User" })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    user = User.find_by(email_address: "channel-login@google.com")
    assert_equal "login", user.signup_metadata["account_creation_channel"]
  end

  test "google callback does not set signup_metadata for existing user" do
    user = users(:regular_user)
    user.create_membership!(status: "draft") unless user.membership
    original_metadata = user.signup_metadata

    state = set_oauth_state!
    stub_google_oauth_for_callback(user_info: { "id" => "google_existing", "email" => user.email_address, "name" => user.name })

    get oauth_google_callback_path, params: { code: "fake-auth-code", state: state }

    assert_equal original_metadata, user.reload.signup_metadata
  end
end
