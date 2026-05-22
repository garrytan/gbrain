require "test_helper"

class DraftReviewsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @draft_post = posts(:draft_post)
    @token = Post.generate_review_token(post_id: @draft_post.id)
    @admin = users(:admin_user)
    @verified_user = users(:verified_user)
  end

  # ── show ──────────────────────────────────────────────────

  test "show: valid token renders 200" do
    get review_path(@token)
    assert_response :success
  end

  # ─── Banner uses the post's outlet, not hardcoded "Garry's List" ─
  # Reviewers on an RA draft should see "Root Access would like to
  # invite you to comment", not "Garry's List would like to invite you".

  test "show: banner names the post's outlet (GL fixture)" do
    get review_path(@token)
    assert_response :success
    # ERB escapes the apostrophe in "Garry's List" → "Garry&#39;s List".
    # Use assert_select on the banner copy + the outlet name separately.
    assert_select "p strong", text: /This post is a draft/
    expected_name = ERB::Util.html_escape(@draft_post.newsroom.outlet.site_name)
    assert_match(/#{Regexp.escape(expected_name)} would like to invite you/, response.body)
  end

  test "show: banner names RA when the post belongs to RA" do
    ra_newsroom = newsrooms(:root_access)
    ra_draft = Post.create!(
      title: "RA Draft", status: "draft", visibility: "public",
      author: @admin, newsroom: ra_newsroom, display_date: Time.current
    )
    ra_token = Post.generate_review_token(post_id: ra_draft.id)

    get review_path(ra_token)
    assert_response :success
    assert_match(/Root Access would like to invite you/, response.body)
    refute_match(/(Garry's List|Garry&#39;s List) would like to invite you/, response.body,
      "must not leak GL branding onto an RA draft review banner")
  end

  test "show: expired/invalid token renders 422" do
    get review_path("garbage-token-value")
    assert_response :unprocessable_entity
    assert_select "h1", /Review Unavailable/
  end

  test "show: published post redirects to public post with flash notice on destination" do
    published = posts(:published_post)
    token = Post.generate_review_token(post_id: published.id)
    get review_path(token)

    expected_url = post_url(published, host: published.newsroom.outlet.host, from_review: 1)
    assert_redirected_to expected_url

    # Follow the redirect and verify the flash actually renders on the
    # destination. Proves the from_review query-param hook works end-to-end,
    # including the cross-host case where cookie-based flash would die.
    follow_redirect!
    assert_response :success
    assert_match(/published since you got the review link/i, response.body)
  end

  test "show: archived post still renders error page (no redirect)" do
    archived = posts(:archived_post)
    token = Post.generate_review_token(post_id: archived.id)
    get review_path(token)
    assert_response :not_found
    assert_select "h1", /Review Unavailable/
    assert_includes response.body, "no longer accepting review comments"
  end

  test "show: nonexistent post returns 404" do
    token = Post.generate_review_token(post_id: 999_999)
    get review_path(token)
    assert_response :not_found
  end

  # ── create_comment ────────────────────────────────────────

  test "create_comment: 401 when not logged in" do
    post review_comment_path(@token), params: {
      body: "Needs a source",
      highlighted_text: "civic engagement"
    }, as: :json

    assert_response :unauthorized
    json = JSON.parse(response.body)
    assert_equal "login_required", json["error"]
    assert json["login_url"].present?
  end

  test "create_comment: success returns comment JSON" do
    sign_in_as(@verified_user)

    assert_difference "DraftComment.count", 1 do
      post review_comment_path(@token), params: {
        body: "This claim needs a source citation.",
        highlighted_text: "healthy democracy",
        text_context: "essential for a healthy democracy",
        paragraph_index: 0
      }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "This claim needs a source citation.", json["body"]
    assert_equal "healthy democracy", json["highlighted_text"]
    assert json["id"].present?
    assert json["author_name"].present?
  end

  test "create_comment: 422 on validation failure" do
    sign_in_as(@verified_user)

    post review_comment_path(@token), params: {
      body: "",
      highlighted_text: "some text"
    }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "validation", json["error"]
    assert json["messages"].any? { |m| m.include?("blank") }
  end

  test "create_comment: 422 on expired token" do
    post review_comment_path("invalid-token"), params: {
      body: "test",
      highlighted_text: "test"
    }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "expired", json["error"]
  end

  test "create_comment: non-member user can comment" do
    regular = users(:regular_user)
    sign_in_as(regular)

    assert_difference "DraftComment.count", 1 do
      post review_comment_path(@token), params: {
        body: "Interesting perspective",
        highlighted_text: "civic activism"
      }, as: :json
    end

    assert_response :success
  end

  test "create_comment: XSS body saved as plain text" do
    sign_in_as(@verified_user)

    xss_body = '<script>alert("xss")</script>'
    post review_comment_path(@token), params: {
      body: xss_body,
      highlighted_text: "some text"
    }, as: :json

    assert_response :success
    comment = DraftComment.last
    assert_equal xss_body, comment.body
  end

  # ── overall comments (no highlighted_text) ───────────────

  test "create_comment: overall comment (no highlighted_text) succeeds" do
    sign_in_as(@verified_user)

    assert_difference "DraftComment.count", 1 do
      post review_comment_path(@token), params: {
        body: "Overall, this draft needs more supporting evidence."
      }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "Overall, this draft needs more supporting evidence.", json["body"]
    assert_nil json["highlighted_text"]
    assert json["id"].present?

    comment = DraftComment.find(json["id"])
    assert comment.overall?
  end

  test "create_comment: overall comment with blank body fails" do
    sign_in_as(@verified_user)

    assert_no_difference "DraftComment.count" do
      post review_comment_path(@token), params: {
        body: ""
      }, as: :json
    end

    assert_response :unprocessable_entity
  end

  test "update_comment: can edit overall comment body" do
    sign_in_as(@verified_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Original overall")

    patch review_comment_update_path(@token, comment.id), params: { body: "Updated overall" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "Updated overall", json["body"]
    assert_nil json["highlighted_text"]
  end

  test "destroy_comment: can delete overall comment" do
    sign_in_as(@verified_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Delete this overall")

    assert_difference "DraftComment.count", -1 do
      delete review_comment_destroy_path(@token, comment.id), as: :json
    end

    assert_response :success
  end

  test "show: overall comments included in page" do
    sign_in_as(@verified_user)
    DraftComment.create!(post: @draft_post, user: @verified_user, body: "Overall feedback here")

    get review_path(@token)
    assert_response :success
    assert_includes response.body, "Overall Comments"
    assert_includes response.body, "Overall feedback here"
  end

  # ── destroy_comment ──────────────────────────────────────

  test "destroy_comment: owner can delete own comment" do
    sign_in_as(@verified_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Delete me", highlighted_text: "test text")

    assert_difference "DraftComment.count", -1 do
      delete review_comment_destroy_path(@token, comment.id), as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["success"]
    assert_equal comment.id, json["id"]
  end

  test "destroy_comment: admin can delete any comment" do
    sign_in_as(@admin)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Admin deletes this", highlighted_text: "test text")

    assert_difference "DraftComment.count", -1 do
      delete review_comment_destroy_path(@token, comment.id), as: :json
    end

    assert_response :success
  end

  test "destroy_comment: non-owner cannot delete" do
    other_user = users(:regular_user)
    sign_in_as(other_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Protected", highlighted_text: "test text")

    assert_no_difference "DraftComment.count" do
      delete review_comment_destroy_path(@token, comment.id), as: :json
    end

    assert_response :forbidden
  end

  test "destroy_comment: unauthenticated returns 401" do
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Protected", highlighted_text: "test text")

    delete review_comment_destroy_path(@token, comment.id), as: :json
    assert_response :unauthorized
  end

  test "destroy_comment: nonexistent comment returns 404" do
    sign_in_as(@verified_user)

    delete review_comment_destroy_path(@token, 999_999), as: :json
    assert_response :not_found
  end

  # ── update_comment ──────────────────────────────────────

  test "update_comment: owner can edit body" do
    sign_in_as(@verified_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Original body", highlighted_text: "test text")

    patch review_comment_update_path(@token, comment.id), params: { body: "Updated body" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "Updated body", json["body"]
    assert_equal comment.id, json["id"]
    assert_equal "test text", json["highlighted_text"]
    comment.reload
    assert_equal "Updated body", comment.body
  end

  test "update_comment: non-owner cannot edit" do
    other_user = users(:regular_user)
    sign_in_as(other_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Original", highlighted_text: "test text")

    patch review_comment_update_path(@token, comment.id), params: { body: "Hacked" }, as: :json

    assert_response :forbidden
    comment.reload
    assert_equal "Original", comment.body
  end

  test "update_comment: validation failure returns 422" do
    sign_in_as(@verified_user)
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Original", highlighted_text: "test text")

    patch review_comment_update_path(@token, comment.id), params: { body: "" }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "validation", json["error"]
  end

  test "update_comment: unauthenticated returns 401" do
    comment = DraftComment.create!(post: @draft_post, user: @verified_user, body: "Original", highlighted_text: "test text")

    patch review_comment_update_path(@token, comment.id), params: { body: "Hacked" }, as: :json
    assert_response :unauthorized
  end

  # ── XSS ─────────────────────────────────────────────────

  test "show: script-closing payload in comment body is escaped in JSON" do
    sign_in_as(@verified_user)
    xss_body = '</script><img src=x onerror=alert(1)>'
    DraftComment.create!(post: @draft_post, user: @verified_user, body: xss_body, highlighted_text: "test text")

    get review_path(@token)
    assert_response :success

    # Extract the JSON data block
    json_match = response.body.match(%r{<script[^>]*id="draft-comments-data"[^>]*>\s*(.*?)\s*</script>}m)
    assert json_match, "Expected draft-comments-data script tag in response"
    json_str = json_match[1]

    # Verify no literal </script> inside the JSON (should be escaped as \u003c/script\u003e)
    refute_includes json_str, "</script>"

    # Verify the JSON is still valid and parseable
    parsed = JSON.parse(json_str)
    assert parsed.is_a?(Array)
    assert_equal xss_body, parsed.last["body"]
  end

  private

  def sign_in_as(user)
    post session_url, params: { email_address: user.email_address, password: "password" }
  end
end
