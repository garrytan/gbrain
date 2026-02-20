require "test_helper"

class OauthControllerTest < ActionDispatch::IntegrationTest
  # ─── Google OAuth callback ─────────────────────────────────

  test "google callback redirects new user to membership path" do
    # Stub the OAuth token exchange and user info fetch
    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)
    mock_auth_code.stubs(:authorize_url).returns("https://accounts.google.com/o/oauth2/auth")

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    # Stub the Google userinfo API response
    google_user_info = { "id" => "google123", "email" => "newgoogle@example.com", "name" => "New Google User" }
    stub_response = stub(body: google_user_info.to_json)
    Net::HTTP.stubs(:get_response).returns(stub_response)

    assert_difference "User.count", 1 do
      get oauth_google_callback_path, params: { code: "fake-auth-code" }
    end

    # New user with no membership should go to /membership
    assert_redirected_to membership_path
  end

  test "google callback redirects existing user with membership to default path" do
    user = users(:regular_user)
    user.create_membership!(status: "draft") unless user.membership

    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    google_user_info = { "id" => "google456", "email" => user.email_address, "name" => user.name }
    stub_response = stub(body: google_user_info.to_json)
    Net::HTTP.stubs(:get_response).returns(stub_response)

    get oauth_google_callback_path, params: { code: "fake-auth-code" }

    # Existing user with membership should NOT go to /membership
    assert_redirected_to root_url
  end

  test "google callback sets email_verified_at for new user" do
    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    google_user_info = { "id" => "google789", "email" => "verified@google.com", "name" => "Verified User" }
    stub_response = stub(body: google_user_info.to_json)
    Net::HTTP.stubs(:get_response).returns(stub_response)

    get oauth_google_callback_path, params: { code: "fake-auth-code" }

    user = User.find_by(email_address: "verified@google.com")
    assert_not_nil user.email_verified_at
  end

  test "google callback does not overwrite existing email_verified_at" do
    user = users(:regular_user)
    original_time = 3.days.ago
    user.update!(email_verified_at: original_time)

    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    google_user_info = { "id" => "google456", "email" => user.email_address, "name" => user.name }
    stub_response = stub(body: google_user_info.to_json)
    Net::HTTP.stubs(:get_response).returns(stub_response)

    get oauth_google_callback_path, params: { code: "fake-auth-code" }

    assert_in_delta original_time, user.reload.email_verified_at, 1.second
  end

  # ─── Discovered user unification via OAuth ────────────────

  test "google callback clears discovered flags for discovered user" do
    discovered = ContactDiscoveryService.find_or_discover("oauth-disc@example.com", source: "inbox_cc")
    assert discovered.discovered?
    assert_equal "off", discovered.email_frequency

    mock_token = mock("token")
    mock_token.stubs(:token).returns("fake-access-token")

    mock_auth_code = mock("auth_code")
    mock_auth_code.stubs(:get_token).returns(mock_token)

    mock_client = mock("client")
    mock_client.stubs(:auth_code).returns(mock_auth_code)

    OAuth2::Client.stubs(:new).returns(mock_client)

    google_user_info = { "id" => "google_disc_1", "email" => "oauth-disc@example.com", "name" => "OAuth Discovered" }
    stub_response = stub(body: google_user_info.to_json)
    Net::HTTP.stubs(:get_response).returns(stub_response)

    assert_no_difference "User.count" do
      get oauth_google_callback_path, params: { code: "fake-auth-code" }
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
end
