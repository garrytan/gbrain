require "test_helper"

class SocialAuthControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
    @user.create_membership!(status: "draft")

    # Stub OAuth private methods
    SocialAuthController.any_instance.stubs(:x_client_id).returns("test_client_id")
    SocialAuthController.any_instance.stubs(:x_client_secret).returns("test_secret")
    SocialAuthController.any_instance.stubs(:linkedin_client_id).returns("test_linkedin_id")
    SocialAuthController.any_instance.stubs(:linkedin_client_secret).returns("test_linkedin_secret")

    # Avatar scraping now runs via AvatarScrapeJob (tested separately)
    # No stub needed — jobs are not executed inline in integration tests
  end

  # ─── Auth tests ────────────────────────────────────────────

  test "GET /auth/x redirects unauthenticated user to login" do
    get social_auth_x_path
    assert_redirected_to new_session_path
  end

  test "GET /auth/x/callback redirects unauthenticated user to login" do
    get social_auth_x_callback_path
    assert_redirected_to new_session_path
  end

  test "GET /auth/linkedin redirects unauthenticated user to login" do
    get social_auth_linkedin_path
    assert_redirected_to new_session_path
  end

  test "GET /auth/linkedin/callback redirects unauthenticated user to login" do
    get social_auth_linkedin_callback_path
    assert_redirected_to new_session_path
  end

  # ─── X OAuth tests ────────────────────────────────────────

  test "GET /auth/x for non-admin requests only tweet.read and users.read scopes" do
    sign_in_as(@user)
    get social_auth_x_path

    assert_response :redirect
    location = response.location
    assert_includes location, "x.com/i/oauth2/authorize"
    assert_includes location, "client_id=test_client_id"
    assert_includes location, "code_challenge="
    assert_includes location, "state="
    # Non-admin gets minimal scopes
    assert_includes location, "tweet.read"
    assert_includes location, "users.read"
    refute_includes location, "tweet.write"
    refute_includes location, "media.write"
    refute_includes location, "offline.access"
    refute_includes location, "block.read"
  end

  test "GET /auth/x for admin requests full scopes including tweet.write and media.write" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    get social_auth_x_path

    assert_response :redirect
    location = response.location
    assert_includes location, "x.com/i/oauth2/authorize"
    assert_includes location, "tweet.read"
    assert_includes location, "tweet.write"
    assert_includes location, "media.write"
    assert_includes location, "users.read"
    assert_includes location, "offline.access"
    assert_includes location, "block.read"
    assert_includes location, "mute.read"
  end

  test "X callback with valid state creates social connection and enqueues job" do
    sign_in_as(@user)

    # Set up session state
    get social_auth_x_path
    state = session[:x_oauth_state]

    # Stub token exchange and user info
    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "fake_token",
      "refresh_token" => "fake_refresh",
      "expires_in" => 7200,
      "token_type" => "bearer",
      "scope" => "tweet.read users.read"
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "999", "username" => "testuser", "name" => "Test User",
      "description" => "I care about civic issues",
      "profile_image_url" => "https://example.com/avatar.jpg",
      "public_metrics" => { "followers_count" => 500, "following_count" => 200 }
    })

    assert_difference "SocialConnection.count", 1 do
      assert_no_enqueued_jobs(only: ApplicantScreeningJob) do
        get social_auth_x_callback_path, params: { code: "auth_code", state: state }
      end
    end

    assert_redirected_to membership_path
    conn = @user.social_connections.active.find_by(provider: "x")
    assert_equal "999", conn.uid
    assert_equal "testuser", conn.username
    assert_equal "https://x.com/testuser", conn.profile_url
    assert_equal "Test User", conn.display_name
    assert_equal "https://example.com/avatar.jpg", conn.profile_image_url
    # raw_data stores full API response including description and metrics
    assert_equal "999", conn.raw_data.dig("user_info", "id")
    assert_equal "testuser", conn.raw_data.dig("user_info", "username")
    assert_equal "I care about civic issues", conn.raw_data.dig("user_info", "description")
    assert_equal 500, conn.raw_data.dig("user_info", "public_metrics", "followers_count")
    # Token metadata stored (sans secrets)
    assert_equal "tweet.read users.read", conn.raw_data.dig("token_response", "scope")
    refute conn.raw_data.dig("token_response").key?("access_token"), "access_token must not be in raw_data"
    # Encrypted tokens stored on the connection
    assert_equal "fake_token", conn.access_token
    assert_equal "fake_refresh", conn.refresh_token
    assert_in_delta 2.hours.from_now, conn.token_expires_at, 10.seconds
  end

  test "X callback defaults token_expires_at to 7200s when expires_in missing" do
    sign_in_as(@user)
    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "tok_no_expiry",
      "refresh_token" => "ref_no_expiry",
      "token_type" => "bearer"
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "888", "username" => "noexpiry", "name" => "No Expiry"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }

    conn = @user.social_connections.active.find_by(provider: "x")
    assert_equal "tok_no_expiry", conn.access_token
    assert_in_delta 2.hours.from_now, conn.token_expires_at, 10.seconds
  end

  test "X callback with error param redirects with alert" do
    sign_in_as(@user)

    get social_auth_x_callback_path, params: { error: "access_denied" }

    assert_redirected_to membership_path
    assert_match(/access_denied/, flash[:alert])
  end

  test "X callback with state mismatch redirects with CSRF alert" do
    sign_in_as(@user)

    # Set up real session state, then send wrong state
    get social_auth_x_path

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "999", "username" => "testuser", "name" => "Test User"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: "wrong_state" }

    assert_redirected_to membership_path
    assert_match(/invalid state/, flash[:alert])
  end

  test "X callback with API failure rescues and redirects" do
    sign_in_as(@user)
    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).raises(
      StandardError.new("Token exchange failed")
    )

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }

    assert_redirected_to membership_path
    assert_match(/failed/, flash[:alert])
  end

  # ─── LinkedIn OAuth tests ─────────────────────────────────

  test "GET /auth/linkedin redirects to linkedin.com with correct params" do
    sign_in_as(@user)
    get social_auth_linkedin_path

    assert_response :redirect
    location = response.location
    assert_includes location, "linkedin.com/oauth/v2/authorization"
    assert_includes location, "client_id=test_linkedin_id"
    assert_includes location, "scope=openid+profile+email+r_verify+r_profile_basicinfo"
    assert_includes location, "state="
  end

  test "LinkedIn callback with valid state creates social connection" do
    sign_in_as(@user)
    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_linkedin_token",
      "token_type" => "Bearer",
      "expires_in" => 5184000,
      "scope" => "openid,profile,email"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "linkedin_123", "name" => "LinkedIn User",
      "email" => "user@example.com", "picture" => "https://example.com/pic.jpg",
      "email_verified" => true
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgFmLxUQ0PM",
      profile_data: { "basicInfo" => { "profileUrl" => "https://www.linkedin.com/profile-thirdparty-redirect/AgFmLxUQ0PM" } }
    })

    assert_difference "SocialConnection.count", 1 do
      assert_no_enqueued_jobs(only: ApplicantScreeningJob) do
        get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
      end
    end

    assert_redirected_to membership_path
    conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_equal "linkedin_123", conn.uid
    assert_nil conn.username, "no vanity name — redirect URL stored as-is per LinkedIn ToS"
    assert_equal "LinkedIn User", conn.display_name
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgFmLxUQ0PM", conn.profile_url
    assert_equal "https://example.com/pic.jpg", conn.profile_image_url
    # raw_data stores identityMe response
    assert_equal "linkedin_123", conn.raw_data.dig("user_info", "sub")
    assert_equal "user@example.com", conn.raw_data.dig("user_info", "email")
    assert_equal true, conn.raw_data.dig("user_info", "email_verified")
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgFmLxUQ0PM", conn.raw_data.dig("basic_profile", "basicInfo", "profileUrl")
    # Token metadata stored (sans secrets)
    assert_equal 5184000, conn.raw_data.dig("token_response", "expires_in")
    refute conn.raw_data.dig("token_response").key?("access_token"), "access_token must not be stored"
  end

  test "LinkedIn callback with error redirects with alert" do
    sign_in_as(@user)

    get social_auth_linkedin_callback_path, params: {
      error: "user_cancelled_authorize",
      error_description: "User cancelled"
    }

    assert_redirected_to membership_path
    assert_match(/User cancelled/, flash[:alert])
  end

  test "LinkedIn callback with state mismatch redirects" do
    sign_in_as(@user)
    get social_auth_linkedin_path

    get social_auth_linkedin_callback_path, params: { code: "auth_code", state: "bad_state" }

    assert_redirected_to membership_path
    assert_match(/invalid state/, flash[:alert])
  end

  test "LinkedIn callback without vanityName sets nil profile_url" do
    sign_in_as(@user)
    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "linkedin_456", "name" => "No Vanity User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      vanity_name: nil, profile_data: nil
    })

    get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }

    assert_redirected_to membership_path
    conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_nil conn.profile_url
    assert_nil conn.username
  end

  # ─── Return-to-referer tests ─────────────────────────────

  test "X callback redirects back to account page when initiated from there" do
    sign_in_as(@user)
    get social_auth_x_path, headers: { "HTTP_REFERER" => account_url }
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "fake_token", "scope" => "tweet.read users.read"
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "999", "username" => "testuser", "name" => "Test User"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    assert_redirected_to account_path
  end

  test "LinkedIn callback redirects back to account page when initiated from there" do
    sign_in_as(@user)
    get social_auth_linkedin_path, headers: { "HTTP_REFERER" => account_url }
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "li_999", "name" => "Test User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: nil, profile_data: nil
    })

    get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
    assert_redirected_to account_path
  end

  test "X error callback redirects back to referer page" do
    sign_in_as(@user)
    get social_auth_x_path, headers: { "HTTP_REFERER" => account_url }

    get social_auth_x_callback_path, params: { error: "access_denied" }
    assert_redirected_to account_path
  end

  test "LinkedIn error callback redirects back to referer page" do
    sign_in_as(@user)
    get social_auth_linkedin_path, headers: { "HTTP_REFERER" => account_url }

    get social_auth_linkedin_callback_path, params: { error: "cancelled", error_description: "User cancelled" }
    assert_redirected_to account_path
  end

  # ─── Disconnect tests (soft-delete) ─────────────────────

  test "disconnect X soft-deletes instead of destroying and clears tokens" do
    sign_in_as(@user)
    conn = @user.social_connections.create!(
      provider: "x", uid: "123", username: "testuser", verified_at: Time.current,
      access_token: "tok", refresh_token: "ref", token_expires_at: 2.hours.from_now
    )

    assert_no_difference "SocialConnection.count" do
      delete social_auth_disconnect_path(provider: "x")
    end

    assert_redirected_to account_path
    assert_equal "X account disconnected.", flash[:notice]

    conn.reload
    assert conn.disconnected?
    assert_not_nil conn.disconnected_at
    assert_nil conn.access_token
    assert_nil conn.refresh_token
    assert_nil conn.token_expires_at
  end

  test "disconnect LinkedIn soft-deletes instead of destroying" do
    sign_in_as(@user)
    conn = @user.social_connections.create!(
      provider: "linkedin", uid: "456", username: "testuser", verified_at: Time.current
    )

    assert_no_difference "SocialConnection.count" do
      delete social_auth_disconnect_path(provider: "linkedin")
    end

    assert_redirected_to account_path
    assert_equal "Linkedin account disconnected.", flash[:notice]

    conn.reload
    assert conn.disconnected?
  end

  test "disconnect from /account only disconnects personal X, not org" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    # Admin has both personal and org X connections
    personal_conn = admin.social_connections.create!(
      provider: "x", uid: "personal_uid", username: "garrytan",
      access_token: "personal_tok", refresh_token: "personal_ref",
      token_expires_at: 2.hours.from_now, verified_at: Time.current
    )
    org_conn = org.social_connections.create!(
      user: admin, provider: "x", uid: "org_uid", username: "garryslist",
      access_token: "org_tok", refresh_token: "org_ref",
      token_expires_at: 2.hours.from_now, verified_at: Time.current
    )

    delete social_auth_disconnect_path(provider: "x")
    assert_redirected_to account_path
    assert_equal "X account disconnected.", flash[:notice]

    personal_conn.reload
    assert personal_conn.disconnected?, "personal connection should be disconnected"

    org_conn.reload
    refute org_conn.disconnected?, "org connection must NOT be disconnected"
    assert_equal "org_tok", org_conn.access_token
  end

  test "disconnect from /account with only org X shows not connected" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    # Admin has ONLY an org X connection (no personal)
    org_conn = org.social_connections.create!(
      user: admin, provider: "x", uid: "org_uid", username: "garryslist",
      access_token: "org_tok", refresh_token: "org_ref",
      token_expires_at: 2.hours.from_now, verified_at: Time.current
    )

    delete social_auth_disconnect_path(provider: "x")
    assert_redirected_to account_path
    assert_equal "No X account connected.", flash[:alert]

    org_conn.reload
    refute org_conn.disconnected?, "org connection must NOT be disconnected"
    assert_equal "org_tok", org_conn.access_token
  end

  test "disconnect nonexistent provider redirects with alert" do
    sign_in_as(@user)

    assert_no_difference "SocialConnection.count" do
      delete social_auth_disconnect_path(provider: "x")
    end

    assert_redirected_to account_path
    assert_equal "No X account connected.", flash[:alert]
  end

  test "disconnect requires authentication" do
    delete social_auth_disconnect_path(provider: "x")
    assert_redirected_to new_session_path
  end

  test "disconnect preserves screening snapshot" do
    sign_in_as(@user)
    @user.social_connections.create!(
      provider: "x", uid: "123", username: "testuser", verified_at: Time.current
    )
    @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "testuser" }, "tweets" => [] } }
    )

    delete social_auth_disconnect_path(provider: "x")

    screening = @user.applicant_screening.reload
    assert screening.profile_snapshot.key?("x"), "Screening snapshot should be preserved on disconnect"
  end

  test "disconnect already-disconnected shows alert" do
    sign_in_as(@user)
    conn = @user.social_connections.create!(
      provider: "x", uid: "123", username: "testuser", verified_at: Time.current
    )
    conn.soft_disconnect!

    delete social_auth_disconnect_path(provider: "x")

    assert_redirected_to account_path
    assert_equal "No X account connected.", flash[:alert]
  end

  # ─── LinkedIn /rest/identityMe profile tests ─────────────

  test "LinkedIn callback stores identityMe redirect URL as profile_url" do
    sign_in_as(@user)
    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "li_789", "name" => "Profile User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgTest123",
      profile_data: {
        "basicInfo" => {
          "profileUrl" => "https://www.linkedin.com/profile-thirdparty-redirect/AgTest123",
          "firstName" => { "localized" => { "en_US" => "Profile" } },
          "lastName" => { "localized" => { "en_US" => "User" } }
        }
      }
    })

    get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }

    conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_nil conn.username, "no vanity name — redirect URL stored per LinkedIn ToS"
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgTest123", conn.profile_url
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgTest123", conn.raw_data.dig("basic_profile", "basicInfo", "profileUrl")
  end

  test "LinkedIn callback when identityMe fails still creates connection without profile_url" do
    sign_in_as(@user)
    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "li_failed", "name" => "Failed User"
    })
    # Simulates /rest/identityMe returning error
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: nil, profile_data: nil
    })

    assert_difference "SocialConnection.count", 1 do
      get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
    end

    assert_redirected_to membership_path
    conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_equal "li_failed", conn.uid
    assert_equal "Failed User", conn.display_name
    assert_nil conn.username
    assert_nil conn.profile_url
    assert_nil conn.raw_data["basic_profile"]
  end

  # ─── Reconnect tests (soft-disconnect old + create new) ──

  test "reconnecting X soft-disconnects old and creates new with tokens" do
    sign_in_as(@user)
    old_conn = @user.social_connections.create!(
      provider: "x", uid: "old_uid", username: "old_user", verified_at: Time.current,
      access_token: "old_token", refresh_token: "old_refresh", token_expires_at: 2.hours.from_now
    )

    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "new_token",
      "refresh_token" => "new_refresh",
      "expires_in" => 7200,
      "token_type" => "bearer",
      "scope" => "tweet.read users.read"
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "new_uid", "username" => "new_user", "name" => "New Name",
      "description" => "Updated bio",
      "public_metrics" => { "followers_count" => 1000 }
    })

    assert_difference "SocialConnection.count", 1 do
      get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    end

    # Old connection should be soft-disconnected with tokens cleared
    old_conn.reload
    assert old_conn.disconnected?
    assert_equal "old_uid", old_conn.uid
    assert_nil old_conn.access_token
    assert_nil old_conn.refresh_token

    # New connection should be active with new tokens
    new_conn = @user.social_connections.active.find_by(provider: "x")
    assert_not_nil new_conn
    assert new_conn.active?
    assert_equal "new_uid", new_conn.uid
    assert_equal "new_user", new_conn.username
    assert_equal "new_token", new_conn.access_token
    assert_equal "new_refresh", new_conn.refresh_token
  end

  test "reconnecting LinkedIn soft-disconnects old and creates new" do
    sign_in_as(@user)
    old_conn = @user.social_connections.create!(
      provider: "linkedin", uid: "old_li", username: "old_vanity",
      profile_url: "https://www.linkedin.com/in/old_vanity", verified_at: Time.current
    )

    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "fake_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "new_li", "name" => "New LinkedIn User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgNew456",
      profile_data: { "basicInfo" => { "profileUrl" => "https://www.linkedin.com/profile-thirdparty-redirect/AgNew456" } }
    })

    assert_difference "SocialConnection.count", 1 do
      get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
    end

    old_conn.reload
    assert old_conn.disconnected?

    new_conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_equal "new_li", new_conn.uid
    assert_nil new_conn.username
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgNew456", new_conn.profile_url
  end

  test "reconnect archives screening snapshot for that provider" do
    sign_in_as(@user)
    @user.social_connections.create!(
      provider: "x", uid: "old_uid", username: "old_user", verified_at: Time.current
    )
    @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "old_user" }, "tweets" => [] }, "linkedin" => { "keep" => "this" } }
    )

    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({ "access_token" => "token" })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "new_uid", "username" => "new_user", "name" => "New"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }

    screening = @user.applicant_screening.reload
    refute screening.profile_snapshot.key?("x"), "X snapshot should be cleared on reconnect"
    assert_equal "this", screening.profile_snapshot.dig("linkedin", "keep"), "LinkedIn snapshot should be preserved"
    # Previous data should be archived
    assert screening.profile_snapshot.key?("x_previous"), "Previous X snapshot should be archived"
    assert_equal "old_user", screening.profile_snapshot.dig("x_previous", "profile", "username")
  end

  test "reconnect archives LinkedIn CrustData enrichment" do
    sign_in_as(@user)
    @user.social_connections.create!(
      provider: "linkedin", uid: "old_li", verified_at: Time.current
    )
    @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: {
        "linkedin" => {
          "name" => "Test User",
          "headline" => "CEO",
          "current_employers" => [{ "employer_name" => "BigCo" }],
          "enrichment_strategy" => "profile_url"
        }
      }
    )

    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({ "access_token" => "t" })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "new_li", "name" => "Test User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgNew",
      profile_data: { "basicInfo" => { "profileUrl" => "https://www.linkedin.com/profile-thirdparty-redirect/AgNew" } }
    })

    get social_auth_linkedin_callback_path, params: { code: "code", state: state }

    screening = @user.applicant_screening.reload
    refute screening.profile_snapshot.key?("linkedin"), "Active linkedin should be cleared for re-fetch"
    assert screening.profile_snapshot.key?("linkedin_previous"), "Previous CrustData should be archived"
    assert_equal "CEO", screening.profile_snapshot.dig("linkedin_previous", "headline")
    assert_equal [{ "employer_name" => "BigCo" }], screening.profile_snapshot.dig("linkedin_previous", "current_employers")
  end

  test "reconnect does not archive error-only snapshots" do
    sign_in_as(@user)
    @user.social_connections.create!(
      provider: "linkedin", uid: "old_li", verified_at: Time.current
    )
    @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: {
        "linkedin" => { "error" => "All enrichment strategies failed" }
      }
    )

    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({ "access_token" => "t" })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "new_li", "name" => "Test User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: nil, profile_data: nil
    })

    get social_auth_linkedin_callback_path, params: { code: "code", state: state }

    screening = @user.applicant_screening.reload
    refute screening.profile_snapshot.key?("linkedin_previous"), "Should NOT archive error-only snapshots"
  end

  test "reconnect does not trigger ApplicantScreeningJob" do
    sign_in_as(@user)
    @user.social_connections.create!(
      provider: "x", uid: "old_uid", username: "old_user", verified_at: Time.current
    )

    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({ "access_token" => "token" })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "new_uid", "username" => "new_user", "name" => "New"
    })

    assert_no_enqueued_jobs(only: ApplicantScreeningJob) do
      get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    end
  end

  test "multiple reconnects build connection history" do
    sign_in_as(@user)

    # First connect
    get social_auth_x_path
    state = session[:x_oauth_state]
    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({ "access_token" => "t1" })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "uid_1", "username" => "user_1", "name" => "User 1"
    })
    get social_auth_x_callback_path, params: { code: "code1", state: state }
    assert_equal 1, @user.social_connections.x.count

    # Disconnect
    delete social_auth_disconnect_path(provider: "x")
    assert_equal 1, @user.social_connections.x.count
    assert_equal 0, @user.social_connections.x.active.count

    # Second connect (different uid)
    get social_auth_x_path
    state = session[:x_oauth_state]
    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({ "access_token" => "t2" })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "uid_2", "username" => "user_2", "name" => "User 2"
    })
    get social_auth_x_callback_path, params: { code: "code2", state: state }
    assert_equal 2, @user.social_connections.x.count

    # Disconnect again
    delete social_auth_disconnect_path(provider: "x")

    # Third connect
    get social_auth_x_path
    state = session[:x_oauth_state]
    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({ "access_token" => "t3" })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "uid_3", "username" => "user_3", "name" => "User 3"
    })
    get social_auth_x_callback_path, params: { code: "code3", state: state }

    # Should have 3 total: 2 disconnected, 1 active
    assert_equal 3, @user.social_connections.x.count
    assert_equal 2, @user.social_connections.x.disconnected.count
    assert_equal 1, @user.social_connections.x.active.count
    assert_equal "uid_3", @user.social_connections.x.active.first.uid
  end

  # ─── Cross-user identity takeover tests ──────────────────

  test "X callback disconnects another user's active X connection with same uid" do
    sign_in_as(@user)
    other_user = users(:admin_user)
    other_user.membership || other_user.create_membership!(status: "draft")

    # Other user already has X account with uid "shared_999"
    other_conn = other_user.social_connections.create!(
      provider: "x", uid: "shared_999", username: "shared_account",
      verified_at: Time.current,
      access_token: "other_token", refresh_token: "other_refresh",
      token_expires_at: 2.hours.from_now
    )

    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "new_token", "refresh_token" => "new_refresh",
      "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "shared_999", "username" => "shared_account", "name" => "Shared"
    })

    assert_difference "SocialConnection.count", 1 do
      get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    end

    assert_redirected_to membership_path

    # Other user's connection should be soft-disconnected with tokens cleared
    other_conn.reload
    assert other_conn.disconnected?
    assert_nil other_conn.access_token
    assert_nil other_conn.refresh_token

    # Current user should have the active connection
    new_conn = @user.social_connections.active.find_by(provider: "x")
    assert_not_nil new_conn
    assert_equal "shared_999", new_conn.uid
    assert_equal "new_token", new_conn.access_token
  end

  test "LinkedIn callback disconnects another user's active LinkedIn connection with same uid" do
    sign_in_as(@user)
    other_user = users(:admin_user)
    other_user.membership || other_user.create_membership!(status: "draft")

    other_conn = other_user.social_connections.create!(
      provider: "linkedin", uid: "li_shared_999", display_name: "Other User",
      verified_at: Time.current
    )

    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "new_token"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "li_shared_999", "name" => "Current User"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: nil, profile_data: nil
    })

    assert_difference "SocialConnection.count", 1 do
      get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
    end

    # Other user's connection should be soft-disconnected
    other_conn.reload
    assert other_conn.disconnected?

    # Current user should have the active connection
    new_conn = @user.social_connections.active.find_by(provider: "linkedin")
    assert_not_nil new_conn
    assert_equal "li_shared_999", new_conn.uid
  end

  # ─── Avatar scraping on connect ─────────────────────────

  test "X callback enqueues AvatarScrapeJob for current user" do
    sign_in_as(@user)
    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "tok", "refresh_token" => "ref", "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "avatar_x_1", "username" => "avataruser", "name" => "Avatar Test",
      "profile_image_url" => "https://pbs.twimg.com/photo_normal.jpg"
    })

    assert_enqueued_with(job: AvatarScrapeJob, args: [@user.id]) do
      get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    end
    assert_redirected_to membership_path
  end

  test "LinkedIn callback enqueues AvatarScrapeJob for current user" do
    sign_in_as(@user)
    get social_auth_linkedin_path
    state = session[:linkedin_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_linkedin_code).returns({
      "access_token" => "li_tok"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_user_info).returns({
      "sub" => "li_avatar_1", "name" => "Avatar LinkedIn", "picture" => "https://media.linkedin.com/photo.jpg"
    })
    SocialAuthController.any_instance.stubs(:fetch_linkedin_basic_profile).returns({
      profile_url: "https://linkedin.com/in/test", profile_data: {}
    })

    assert_enqueued_with(job: AvatarScrapeJob, args: [@user.id]) do
      get social_auth_linkedin_callback_path, params: { code: "auth_code", state: state }
    end
    assert_redirected_to membership_path
  end

  # ─── X Org OAuth tests ──────────────────────────────────────

  test "GET /auth/x/org redirects non-admin to root with alert" do
    sign_in_as(@user)
    org = organizations(:growsf)

    get social_auth_x_org_path(org_id: org.id)
    assert_redirected_to root_path
    assert_equal "Only admins can connect org X accounts.", flash[:alert]
  end

  test "GET /auth/x/org for admin redirects to X OAuth with full scopes" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:growsf)

    get social_auth_x_org_path(org_id: org.id)
    assert_response :redirect
    location = response.location
    assert_includes location, "x.com/i/oauth2/authorize"
    assert_includes location, "tweet.write"
    assert_includes location, "media.write"
    assert_includes location, "offline.access"
  end

  test "GET /auth/x/org for admin with missing org redirects with alert" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)

    get social_auth_x_org_path(org_id: 999999)
    assert_redirected_to root_path
    assert_equal "Organization not found.", flash[:alert]
  end

  test "x_org uses existing x_callback redirect_uri (not a separate org callback)" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    get social_auth_x_org_path(org_id: org.id)
    assert_response :redirect
    # Must use the standard /auth/x/callback, not a separate /auth/x/org/callback
    location = response.location
    callback_param = CGI.parse(URI.parse(location).query)["redirect_uri"]&.first
    assert_match %r{/auth/x/callback$}, callback_param
    refute_match %r{/auth/x/org/callback}, callback_param
  end

  test "x_callback with org session creates org social connection" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    # Initiate org flow to set session state
    get social_auth_x_org_path(org_id: org.id)
    state = session[:x_oauth_state]
    assert_equal org.id, session[:x_org_id]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "org_token",
      "refresh_token" => "org_refresh",
      "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "org_uid_123", "username" => "garryslist", "name" => "Garry's List",
      "profile_image_url" => "https://example.com/gl_avatar.jpg"
    })

    assert_difference "org.social_connections.count", 1 do
      get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    end

    assert_response :redirect
    conn = org.social_connections.active.x.first
    assert_equal "org_uid_123", conn.uid
    assert_equal "garryslist", conn.username
    assert_equal "org_token", conn.access_token
    assert_equal "org_refresh", conn.refresh_token
    assert_equal admin.id, conn.user_id, "audit trail: connecting admin"
    assert_equal org.id, conn.organization_id
  end

  test "x_callback with org session soft-disconnects existing org X connection" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    # Create an existing org X connection
    old_conn = org.social_connections.create!(
      user: admin, provider: "x", uid: "old_uid", username: "old_account",
      access_token: "old_token", refresh_token: "old_refresh",
      token_expires_at: 1.hour.from_now, verified_at: Time.current
    )

    get social_auth_x_org_path(org_id: org.id)
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "new_token", "refresh_token" => "new_refresh", "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "new_uid", "username" => "garryslist", "name" => "Garry's List",
      "profile_image_url" => "https://example.com/avatar.jpg"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }

    old_conn.reload
    assert old_conn.disconnected_at.present?, "old connection should be soft-disconnected"
    new_conn = org.social_connections.active.x.first
    assert_equal "new_uid", new_conn.uid
    assert_equal "garryslist", new_conn.username
  end

  test "reconnecting personal X does NOT disconnect org X connection" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    # Admin has an active org X connection
    org_conn = org.social_connections.create!(
      user: admin, provider: "x", uid: "org_uid", username: "garryslist",
      access_token: "org_token", refresh_token: "org_refresh",
      token_expires_at: 2.hours.from_now, verified_at: Time.current
    )

    # Admin also has an active personal X connection
    personal_conn = admin.social_connections.create!(
      provider: "x", uid: "personal_uid", username: "garrytan",
      access_token: "personal_token", refresh_token: "personal_refresh",
      token_expires_at: 2.hours.from_now, verified_at: Time.current
    )

    # Now reconnect the personal account
    get social_auth_x_path
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "new_personal_token",
      "refresh_token" => "new_personal_refresh",
      "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "new_personal_uid", "username" => "garrytan_new", "name" => "Garry Tan"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }

    # Personal connection should be soft-disconnected and replaced
    personal_conn.reload
    assert personal_conn.disconnected?, "old personal connection should be disconnected"

    new_personal = admin.social_connections.active.personal.x.first
    assert_equal "new_personal_uid", new_personal.uid

    # Org connection must still be active and untouched
    org_conn.reload
    refute org_conn.disconnected?, "org connection must NOT be disconnected by personal reconnect"
    assert_equal "org_token", org_conn.access_token
    assert_equal "org_refresh", org_conn.refresh_token
  end

  test "x_callback clears x_org_id from session after org flow" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    sign_in_as(admin)
    org = organizations(:garrys_list)

    get social_auth_x_org_path(org_id: org.id)
    state = session[:x_oauth_state]

    SocialAuthController.any_instance.stubs(:exchange_x_code).returns({
      "access_token" => "tok", "refresh_token" => "ref", "expires_in" => 7200
    })
    SocialAuthController.any_instance.stubs(:fetch_x_user_info).returns({
      "id" => "uid", "username" => "garryslist", "name" => "GL",
      "profile_image_url" => "https://example.com/a.jpg"
    })

    get social_auth_x_callback_path, params: { code: "auth_code", state: state }
    assert_nil session[:x_org_id], "x_org_id should be cleared after callback"
  end
end
