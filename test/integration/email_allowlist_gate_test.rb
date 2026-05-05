# frozen_string_literal: true

require "test_helper"

# Locks down the EmailAllowlist gate end-to-end. The gate is
# auth-method-agnostic — it admits any signed-in User whose
# email_address matches the allowlist, regardless of how they
# signed in.
class EmailAllowlistGateTest < ActionDispatch::IntegrationTest
  # Use the existing admin/regular fixtures but only for their email
  # addresses; the gate doesn't care about role.
  setup do
    @insider  = users(:admin_user)         # email = admin@garryslist.org (insider domain)
    @outsider = users(:regular_user)       # email = different

    # Gate now requires email_verified_at — the fixture rows have it
    # nil, so positive-path tests need to mark it verified explicitly.
    # Negative tests that rely on unverified status still set nil.
    @insider.update!(email_verified_at: Time.current)
    @outsider.update!(email_verified_at: Time.current)
  end

  # ── Predicate dispatch ─────────────────────────────────────────

  test "anonymous visitor is bounced through request_authentication" do
    with_email_allowlist_gate(allowed_domains: [@insider.email_address.split("@").last]) do
      get root_path
      assert_redirected_to new_session_path
    end
  end

  test "agent_pass cookie does NOT bypass an EmailAllowlist gate" do
    # EmailAllowlist is a real perimeter (e.g. allowing only YC org
    # emails into a prod workspace). The agent door's cookie is for
    # bypassing AdminOnly staging walls — it must NOT silently
    # disable an allowlist. Default-deny on `Gates::Base#agent_bypassable?`
    # + no opt-in on EmailAllowlist makes the wall hold.
    with_email_allowlist_gate(allowed_domains: ["garryslist.org"]) do
      set_agent_pass_cookie
      get root_path
      assert_redirected_to new_session_path
    end
  end

  test "anonymous visitor's return_to is preserved" do
    with_email_allowlist_gate(allowed_domains: ["garryslist.org"]) do
      get "/admin/posts"
      assert_redirected_to new_session_path
      assert_equal "http://www.example.com/admin/posts",
        request.session["return_to_after_authenticating"]
    end
  end

  test "user whose domain matches the allowlist is admitted" do
    domain = @insider.email_address.split("@").last
    with_email_allowlist_gate(allowed_domains: [domain]) do
      sign_in_as(@insider)
      get root_path
      assert_response :success
    end
  end

  test "user whose exact email matches the allowlist is admitted" do
    with_email_allowlist_gate(allowed_emails: [@outsider.email_address]) do
      sign_in_as(@outsider)
      get root_path
      assert_response :success
    end
  end

  test "password-signup with fake @allowed-domain email does NOT pass the gate" do
    # Real attack vector: RegistrationsController#create signs the
    # user in immediately without email verification. Without the
    # email_verified_at check on the gate, any visitor could register
    # eve@garryslist.org and bypass the wall.
    domain = @insider.email_address.split("@").last
    with_email_allowlist_gate(allowed_domains: [domain]) do
      # Build an unverified User row directly — equivalent to what
      # RegistrationsController#create produces.
      eve = User.create!(
        email_address: "eve@#{domain}",
        canonical_email: "eve@#{domain}",
        name: "Eve",
        password: "password",
        accepted_tos_at: Time.current
      )
      assert_nil eve.email_verified_at

      sign_in_as(eve)
      get root_path
      assert_response :forbidden
    end
  end

  test "user whose email and domain miss both lists gets 403" do
    with_email_allowlist_gate(
      allowed_emails: ["specific@elsewhere.com"],
      allowed_domains: ["nowhere.test"]
    ) do
      sign_in_as(@insider)
      get root_path
      assert_response :forbidden
    end
  end

  test "auth-method-agnostic — magic-link sign-in passes the gate too" do
    # Mint a magic-link token, redeem it, then hit a gated page.
    # The gate doesn't care that auth was magic-link; only the
    # email matters.
    domain = @insider.email_address.split("@").last
    with_email_allowlist_gate(allowed_domains: [domain]) do
      token = @insider.generate_token_for(:magic_link)
      get magic_link_token_path(token: token)
      get root_path
      assert_response :success
    end
  end

  # ── Auth controllers must remain reachable ─────────────────────

  test "/sessions/new is reachable while locked out" do
    with_email_allowlist_gate(allowed_domains: ["garryslist.org"]) do
      get new_session_path
      assert_response :success
    end
  end

  test "Google OAuth start is reachable while locked out" do
    with_email_allowlist_gate(allowed_domains: ["garryslist.org"]) do
      get oauth_google_path
      assert_response :redirect
    end
  end

  private

  def sign_in_as(user)
    user.update!(password: "password") if user.password_digest.blank?
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
