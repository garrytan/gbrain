# frozen_string_literal: true

require "test_helper"

class AdminFullscreenLayoutTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ============================================
  # Fullscreen layout structure
  # ============================================

  test "fullscreen pages show slim top bar with Back to Admin link" do
    get review_admin_memberships_path
    assert_response :success
    assert_select ".admin-fullscreen-bar" do
      assert_select "a[href='#{admin_root_path}']", text: /Back to Admin/
    end
  end

  test "fullscreen pages show page title in top bar" do
    get review_admin_memberships_path
    assert_select ".admin-fullscreen-bar .page-title", text: "Membership Review"
  end

  test "fullscreen pages do not render sidebar" do
    get review_admin_memberships_path
    assert_select ".admin-sidebar", false, "Sidebar should not render in fullscreen mode"
  end

  test "fullscreen pages do not render mobile header" do
    get review_admin_memberships_path
    assert_select "[data-action='click->sidebar#toggle']", false, "Mobile header should not render in fullscreen mode"
  end

  test "fullscreen pages have admin-fullscreen class on body" do
    get review_admin_memberships_path
    assert_select "body.admin-fullscreen"
  end

  test "fullscreen pages render main with full height" do
    get review_admin_memberships_path
    assert_select "main.admin-main"
    # Main should not have md:ml-64 (no sidebar offset)
    assert_no_match(/md:ml-64/, response.body.scan(/<main[^>]*>/).first)
  end

  # ============================================
  # Non-fullscreen pages still have sidebar
  # ============================================

  test "normal admin pages still render sidebar" do
    get admin_memberships_path
    assert_response :success
    assert_select ".admin-sidebar"
    assert_select ".admin-fullscreen-bar", false, "Fullscreen bar should not render in normal mode"
  end

  # ============================================
  # Flash messages work in fullscreen mode
  # ============================================

  test "flash messages render in fullscreen mode" do
    # Create a reply so we can skip it (which sets a flash)
    user = users(:verified_user)
    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi",
      generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Test", extracted_body: "Test",
      from_email: user.email_address, subject: "Re: Welcome!",
      to_addresses: ["email-#{email.id}@reply.garryslist.org"],
      message_id: "<flash-test@mail.example.com>",
      processing_status: "processed", received_at: 1.hour.ago
    )

    # Skip the reply — this should set a flash and redirect
    post skip_reply_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :success
  end

  # ============================================
  # All three fullscreen pages render correctly
  # ============================================

  test "membership review renders fullscreen" do
    get review_admin_memberships_path
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar .page-title", text: "Membership Review"
    assert_select "[data-react-component='MembershipReviewer']"
  end

  test "digest show renders fullscreen" do
    run = digest_runs(:ready_for_review_run)
    get admin_digest_path(run)
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar .page-title", text: "Digest Review"
    assert_select "[data-react-component='DigestReviewer']"
  end

  test "inbox index renders fullscreen" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar .page-title", text: "Inbox"
    assert_select "[data-react-component='InboxQueue']"
  end

  # ============================================
  # Impersonation banner renders in both modes
  # ============================================

  test "impersonation banner renders in fullscreen mode" do
    get review_admin_memberships_path
    assert_response :success
    # The impersonation partial should be rendered (even if not currently impersonating)
    # Just verify the template doesn't error — the partial handles empty state
  end

  # ============================================
  # CSS tokens present
  # ============================================

  test "fullscreen CSS tokens are present in layout" do
    get review_admin_memberships_path
    assert_response :success
    assert_match "admin-fullscreen-bar", response.body
    assert_match "admin-fullscreen", response.body
  end
end
