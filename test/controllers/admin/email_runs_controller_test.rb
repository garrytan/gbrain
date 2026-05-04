require "test_helper"

class Admin::EmailRunsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @digest_run = digest_runs(:ready_for_review_run)
    @generic_run = GenericEmailRun.create!(
      name: "Test Generic",
      event: events(:launch_party),
      email_type: "save_the_date",
      status: "ready_for_review",
      audience_filter: { "audience_choice" => "event_invite_list" },
      total_count: 5,
      generated_count: 5
    )
  end

  # ============================================
  # Index — unified view
  # ============================================

  test "index renders unified email runs page" do
    get admin_email_runs_path
    assert_response :success
    assert_match "Email Runs", response.body
  end

  test "index shows both digest and generic email runs" do
    get admin_email_runs_path
    assert_response :success
    assert_match "Digest", response.body
    assert_match "Generic Email", response.body
  end

  test "index shows type filter pills" do
    get admin_email_runs_path
    assert_response :success
    assert_match "Digests", response.body
    assert_match "Generic", response.body
  end

  test "index filters by digest type excludes generic emails" do
    get admin_email_runs_path(type: "digest")
    assert_response :success
    assert_match "Digest", response.body
    refute_match review_admin_generic_email_run_path(@generic_run), response.body
  end

  test "index filters by generic_email type excludes digests" do
    get admin_email_runs_path(type: "generic_email")
    assert_response :success
    refute_match admin_digest_path(@digest_run), response.body
  end

  test "legacy event_email type filter redirects to generic_email semantics" do
    # Old bookmarks pointing at type=event_email still work — controller maps
    # the legacy filter onto generic_email post-EventEmailRun consolidation.
    get admin_email_runs_path(type: "event_email")
    assert_response :success
    refute_match admin_digest_path(@digest_run), response.body
  end

  test "index filters digests by frequency" do
    get admin_email_runs_path(type: "digest", frequency: "daily")
    assert_response :success
  end

  test "index shows archived filter" do
    get admin_email_runs_path(filter: "archived")
    assert_response :success
  end

  test "index combines type and archive filters" do
    get admin_email_runs_path(type: "digest", filter: "archived")
    assert_response :success
  end

  # ============================================
  # Review links
  # ============================================

  test "digest runs link to digest review page" do
    get admin_email_runs_path
    assert_response :success
    assert_match admin_digest_path(@digest_run), response.body
  end

  test "generic email runs link to generic review page" do
    get admin_email_runs_path
    assert_response :success
    assert_match review_admin_generic_email_run_path(@generic_run), response.body
  end

  # ============================================
  # Auth
  # ============================================

  test "index requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))
    get admin_email_runs_path
    assert_redirected_to root_path
  end

  test "index not accessible when logged out" do
    delete session_path
    get admin_email_runs_path
    assert_response :redirect
  end

  # ============================================
  # Create modals render
  # ============================================

  test "index renders digest create modal with subscriber counts instead of audience selector" do
    get admin_email_runs_path
    assert_match "Generate New Digest", response.body
    assert_match "Frequency", response.body
    assert_match "subscribers", response.body
    assert_no_match "Active members only", response.body
    assert_no_match "Sample (random 20", response.body
  end

  test "index renders generic email create modal" do
    get admin_email_runs_path
    assert_match "New Generic Email Run", response.body
    assert_match "Email type", response.body
  end

  # ============================================
  # Pagination
  # ============================================

  test "index supports page parameter" do
    get admin_email_runs_path(page: 1)
    assert_response :success
  end

  test "index handles out-of-range page gracefully" do
    get admin_email_runs_path(page: 999)
    assert_response :success
  end

  # ============================================
  # Subscriber count includes footer-only users
  # ============================================

  test "compute_subscriber_counts includes users with no membership row" do
    footer_user = User.create!(
      email_address: "footer-#{SecureRandom.hex(4)}@example.com",
      name: "Footer Signup",
      email_frequency: "weekly"
    )
    assert_nil footer_user.membership, "Precondition: no membership row"

    get admin_email_runs_path
    assert_response :success

    weekly_count = controller.instance_variable_get(:@subscriber_counts)[:weekly]
    assert weekly_count > 0, "Weekly count should be positive"

    expected = User.real.not_blocked.where.not(email_address: [nil, ""])
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status != ?", "rejected")
      .where(email_frequency: %w[daily weekly]).distinct.count
    assert_equal expected, weekly_count

    assert_includes User.real.not_blocked.where.not(email_address: [nil, ""])
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status != ?", "rejected")
      .where(email_frequency: %w[daily weekly]).pluck(:id), footer_user.id
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
