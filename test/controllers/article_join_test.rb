require "test_helper"

class ArticleJoinTest < ActionDispatch::IntegrationTest
  setup do
    @existing_user = users(:regular_user)
    @passwordless_user = users(:passwordless_user)
  end

  # ─── New user (happy path) ───────────────────────────────

  test "quick_start with new email creates user and membership" do
    assert_difference ["User.count", "Membership.count"], 1 do
      assert_enqueued_emails 1 do
        post article_join_path, params: { email: "brand-new@example.com" }, as: :turbo_stream
      end
    end

    assert_response :success
    assert_equal "text/vnd.turbo-stream.html", response.media_type

    user = User.find_by(email_address: "brand-new@example.com")
    assert_not_nil user
    assert_nil user.password_digest
    assert_not_nil user.membership
    assert user.membership.draft?
  end

  test "quick_start stores referral_source as JSON with article URL" do
    post article_join_path, params: {
      email: "tracked@example.com",
      source_url: "https://garryslist.org/posts/cool-article"
    }, as: :turbo_stream

    membership = User.find_by(email_address: "tracked@example.com").membership
    referral = JSON.parse(membership.referral_source)
    assert_equal "https://garryslist.org/posts/cool-article", referral["article"]
  end

  test "quick_start with new email sends magic link and shows check email" do
    assert_enqueued_emails 1 do
      post article_join_path, params: { email: "newlogin@example.com" }, as: :turbo_stream
    end
    assert_response :success
    assert_match /Check your email/, response.body
  end

  test "quick_start with new email does not log user in immediately" do
    post article_join_path, params: { email: "noinstantlogin@example.com" }, as: :turbo_stream
    assert_response :success

    user = User.find_by(email_address: "noinstantlogin@example.com")
    assert_empty user.sessions
  end

  test "quick_start with new email magic link redirects to membership with src=article" do
    post article_join_path, params: { email: "turboflow@example.com" }, as: :turbo_stream

    user = User.find_by(email_address: "turboflow@example.com")
    token = user.generate_token_for(:magic_link)
    # redirect_to is embedded in the magic link URL, not stored in session
    get magic_link_token_path(token: token, redirect_to: "/membership?src=article")
    assert_redirected_to membership_url(src: "article")
  end

  test "magic link click sets email_verified_at" do
    post article_join_path, params: { email: "verify@example.com" }, as: :turbo_stream

    user = User.find_by(email_address: "verify@example.com")
    assert_nil user.email_verified_at

    token = user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    assert_not_nil user.reload.email_verified_at
  end

  test "quick_start with new email as HTML redirects to magic_link_sent" do
    post article_join_path, params: { email: "htmlflow@example.com" }
    assert_redirected_to magic_link_sent_path
  end

  # ─── Existing user ───────────────────────────────────────

  test "quick_start with existing email sends magic link" do
    assert_no_difference "User.count" do
      assert_enqueued_emails 1 do
        post article_join_path, params: { email: @existing_user.email_address }, as: :turbo_stream
      end
    end

    assert_response :success
    assert_match /Check your email/, response.body
  end

  test "quick_start with existing email does not create session" do
    session_count_before = @existing_user.sessions.count
    post article_join_path, params: { email: @existing_user.email_address }, as: :turbo_stream
    assert_equal session_count_before, @existing_user.sessions.count
  end

  test "quick_start with existing email embeds redirect_to for article-relogin tracking" do
    post article_join_path, params: { email: @existing_user.email_address }, as: :turbo_stream

    token = @existing_user.generate_token_for(:magic_link)
    # redirect_to is embedded in the magic link URL, not stored in session
    get magic_link_token_path(token: token, redirect_to: "/membership?src=article-relogin")
    assert_redirected_to membership_url(src: "article-relogin")
  end

  test "quick_start with existing user saves referral on membership" do
    @existing_user.create_membership!(status: "draft")

    post article_join_path, params: {
      email: @existing_user.email_address,
      source_url: "https://garryslist.org/posts/returning-reader"
    }, as: :turbo_stream

    referral = JSON.parse(@existing_user.membership.reload.referral_source)
    assert_equal "https://garryslist.org/posts/returning-reader", referral["article"]
  end

  test "quick_start with existing user does not overwrite existing referral" do
    @existing_user.create_membership!(status: "draft", referral_source: '{"article":"https://garryslist.org/posts/original"}')

    post article_join_path, params: {
      email: @existing_user.email_address,
      source_url: "https://garryslist.org/posts/second-visit"
    }, as: :turbo_stream

    referral = JSON.parse(@existing_user.membership.reload.referral_source)
    assert_equal "https://garryslist.org/posts/original", referral["article"]
  end

  test "quick_start with existing user without membership creates draft with referral" do
    assert_nil @existing_user.membership

    post article_join_path, params: {
      email: @existing_user.email_address,
      source_url: "https://garryslist.org/posts/first-article"
    }, as: :turbo_stream

    membership = @existing_user.reload.membership
    assert_not_nil membership
    assert membership.draft?
    referral = JSON.parse(membership.referral_source)
    assert_equal "https://garryslist.org/posts/first-article", referral["article"]
  end

  test "quick_start with existing passwordless user sends magic link" do
    assert_enqueued_emails 1 do
      post article_join_path, params: { email: @passwordless_user.email_address }, as: :turbo_stream
    end
    assert_response :success
    assert_match /Check your email/, response.body
  end

  test "quick_start as HTML for existing user redirects to magic_link_sent" do
    post article_join_path, params: { email: @existing_user.email_address }
    assert_redirected_to magic_link_sent_path
  end

  # ─── Validation / edge cases ─────────────────────────────

  test "quick_start with blank email returns error" do
    assert_no_difference "User.count" do
      post article_join_path, params: { email: "" }, as: :turbo_stream
    end
    assert_response :unprocessable_entity
    assert_match /valid email/, response.body
  end

  test "quick_start with invalid email returns error" do
    assert_no_difference "User.count" do
      post article_join_path, params: { email: "not-an-email" }, as: :turbo_stream
    end
    assert_response :unprocessable_entity
    assert_match /valid email/, response.body
  end

  test "quick_start with missing email param returns error" do
    assert_no_difference "User.count" do
      post article_join_path, as: :turbo_stream
    end
    assert_response :unprocessable_entity
  end

  test "quick_start is case insensitive for email" do
    assert_no_difference "User.count" do
      post article_join_path, params: { email: @existing_user.email_address.upcase }, as: :turbo_stream
    end
    assert_response :success
    assert_match /Check your email/, response.body
  end

  test "quick_start strips whitespace from email" do
    assert_difference "User.count", 1 do
      post article_join_path, params: { email: "  whitespace@example.com  " }, as: :turbo_stream
    end
    assert User.exists?(email_address: "whitespace@example.com")
  end

  # ─── Race condition ──────────────────────────────────────

  test "quick_start handles race condition when user created between find and save" do
    User.stubs(:find_by_email_or_canonical).with("race@example.com").returns(nil).then.returns(@existing_user)
    User.any_instance.stubs(:save).raises(ActiveRecord::RecordNotUnique.new("duplicate"))
    User.stubs(:find_by!).with(email_address: "race@example.com").returns(@existing_user)

    assert_enqueued_emails 1 do
      post article_join_path, params: { email: "race@example.com" }, as: :turbo_stream
    end

    assert_response :success
    assert_match /Check your email/, response.body
  end
end
