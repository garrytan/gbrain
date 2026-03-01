require "test_helper"

class ArticleJoinFlowTest < ActionDispatch::IntegrationTest
  # ─── New user full flow ──────────────────────────────────

  test "new user: article popup → magic link → membership page with benefits and referral tracked" do
    source = "https://garryslist.org/posts/great-article"

    assert_difference "User.count", 1 do
      assert_enqueued_emails 1 do
        post article_join_path, params: { email: "reader@example.com", source_url: source }
      end
    end

    user = User.find_by(email_address: "reader@example.com")
    referral = JSON.parse(user.membership.referral_source)
    assert_equal source, referral["article"]

    # HTML fallback redirects to magic_link_sent
    assert_redirected_to magic_link_sent_path

    # Click magic link → lands on membership with benefits
    # redirect_to is embedded in the magic link URL, not stored in session
    token = user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "/membership?src=article")
    assert_redirected_to membership_url(src: "article")
    follow_redirect!
    assert_response :success

    assert_match /Weekly personalized emails/, response.body
    assert_match /Sourced stories/, response.body
    assert_match /Real community/, response.body
    assert_match /Accountability tools/, response.body
    assert_match /Complete Your Application/, response.body
  end

  # ─── Existing user full flow ─────────────────────────────

  test "existing user: article popup → magic link → membership with relogin tracking" do
    user = users(:regular_user)

    assert_no_difference "User.count" do
      assert_enqueued_emails 1 do
        post article_join_path, params: { email: user.email_address }
      end
    end

    assert_redirected_to magic_link_sent_path

    # redirect_to is embedded in the magic link URL, not stored in session
    token = user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "/membership?src=article-relogin")

    assert_redirected_to membership_url(src: "article-relogin")
    follow_redirect!
    assert_response :success
    assert_match /Weekly personalized emails/, response.body
  end

  # ─── New user sees application form ─────────────────────

  test "new user from article with source_url stores referral as JSON" do
    post article_join_path, params: { email: "draftuser@example.com", source_url: "https://garryslist.org/posts/another-post" }

    user = User.find_by(email_address: "draftuser@example.com")
    referral = JSON.parse(user.membership.referral_source)
    assert_equal "https://garryslist.org/posts/another-post", referral["article"]

    # Redirects to magic link sent page
    assert_redirected_to magic_link_sent_path

    # After clicking magic link, lands on membership with application form
    # redirect_to is embedded in the magic link URL, not stored in session
    token = user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "/membership?src=article")
    assert_redirected_to membership_url(src: "article")
    follow_redirect!
    assert_response :success
    assert_match /Complete Your Application/, response.body
  end

  test "new user from article without source_url and no external referrer has nil referral" do
    post article_join_path, params: { email: "nosource@example.com" }

    user = User.find_by(email_address: "nosource@example.com")
    assert_nil user.membership.referral_source

    assert_redirected_to magic_link_sent_path
  end

  # ─── Admin referral display ──────────────────────────────

  test "admin user page shows referral source from article join" do
    post article_join_path, params: { email: "adminview@example.com", source_url: "https://garryslist.org/posts/tracked" }

    sign_in_as(users(:admin_user))
    user = User.find_by(email_address: "adminview@example.com")
    get admin_user_path(user)
    assert_response :success
    assert_match /garryslist\.org\/posts\/tracked/, response.body
  end

  test "admin user page shows Unknown when no referral data" do
    sign_in_as(users(:admin_user))
    get admin_user_path(users(:regular_user))
    assert_response :success
    assert_match /Unknown/, response.body
  end

  # ─── External referrer tracking ──────────────────────────

  test "external referrer from session is included in referral_source JSON" do
    get root_path, headers: { "HTTP_REFERER" => "https://twitter.com/garrytan/status/123" }

    post article_join_path, params: { email: "fromtwitter@example.com", source_url: "https://garryslist.org/posts/good-article" }

    user = User.find_by(email_address: "fromtwitter@example.com")
    referral = JSON.parse(user.membership.referral_source)
    assert_equal "https://garryslist.org/posts/good-article", referral["article"]
    assert_equal "https://twitter.com/garrytan/status/123", referral["external"]

    assert_redirected_to magic_link_sent_path
  end
end
