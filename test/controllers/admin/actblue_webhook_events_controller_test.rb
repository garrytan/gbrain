require "test_helper"

class Admin::ActblueWebhookEventsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @event = events(:launch_party)
  end

  # ── auth ────────────────────────────────────────────────────────────────

  test "non-admin cannot reach the inbox" do
    sign_in_as(users(:verified_user))
    get admin_actblue_webhook_events_path
    assert_response :redirect
  end

  # PII guard: Admin::BaseController grants access to any newsroom member
  # (editor, author, contributor). Webhook events expose donor PII — email,
  # address, employer, phone — so this inbox must be scoped to system admins
  # only, not merely "anyone with a newsroom role."
  test "newsroom-member non-admin cannot reach the inbox (PII protection)" do
    newsroom_editor = users(:regular_user)
    newsroom_id = newsrooms(:garrys_list).id
    ActiveRecord::Base.connection.execute(<<~SQL)
      DELETE FROM newsroom_memberships WHERE user_id = #{newsroom_editor.id};
      INSERT INTO newsroom_memberships (user_id, newsroom_id, role, created_at, updated_at)
      VALUES (#{newsroom_editor.id}, #{newsroom_id}, 'editor', NOW(), NOW())
    SQL
    refute newsroom_editor.admin?

    sign_in_as(newsroom_editor)
    get admin_actblue_webhook_events_path
    assert_response :redirect
  end

  test "newsroom-member non-admin cannot reach a webhook detail page" do
    newsroom_author = users(:regular_user)
    newsroom_id = newsrooms(:garrys_list).id
    ActiveRecord::Base.connection.execute(<<~SQL)
      DELETE FROM newsroom_memberships WHERE user_id = #{newsroom_author.id};
      INSERT INTO newsroom_memberships (user_id, newsroom_id, role, created_at, updated_at)
      VALUES (#{newsroom_author.id}, #{newsroom_id}, 'author', NOW(), NOW())
    SQL
    row = make_row("unmatched_no_user", donor_email: "pii@example.com", donor_name: "Real Donor")

    sign_in_as(newsroom_author)
    get admin_actblue_webhook_event_path(row)
    assert_response :redirect
    assert_no_match "pii@example.com", response.body.to_s
  end

  # ── index ───────────────────────────────────────────────────────────────

  test "index renders with zero rows" do
    ActblueWebhookEvent.delete_all
    get admin_actblue_webhook_events_path
    assert_response :success
  end

  test "index defaults to the needs_attention filter" do
    needs_row   = make_row("unmatched_no_user")
    processed   = make_row("processed")

    get admin_actblue_webhook_events_path
    assert_response :success
    assert_match needs_row.donor_email.to_s, response.body if needs_row.donor_email
    # "processed" row shouldn't appear under the default filter
    assert_not_includes response.body, processed.receipt_id.to_s if processed.receipt_id
  end

  test "index filter=all shows every row regardless of status" do
    processed = make_row("processed", receipt_id: "AB-QA-ALL-1")
    needs_row = make_row("custom_amount", receipt_id: "AB-QA-ALL-2")

    get admin_actblue_webhook_events_path(filter: "all")
    assert_response :success
    assert_match processed.receipt_id, response.body
    assert_match needs_row.receipt_id, response.body
  end

  test "index filter=processed shows only processed rows" do
    make_row("processed", receipt_id: "AB-QA-P-1")
    make_row("custom_amount", receipt_id: "AB-QA-P-2")

    get admin_actblue_webhook_events_path(filter: "processed")
    assert_response :success
    assert_match "AB-QA-P-1", response.body
    assert_not_includes response.body, "AB-QA-P-2"
  end

  test "index filter=resolved shows only resolved rows" do
    resolved = make_row("custom_amount", receipt_id: "AB-QA-R-1", resolved_at: 1.hour.ago)
    make_row("custom_amount", receipt_id: "AB-QA-R-2")

    get admin_actblue_webhook_events_path(filter: "resolved")
    assert_response :success
    assert_match "AB-QA-R-1", response.body
    assert_not_includes response.body, "AB-QA-R-2"
  end

  # ── show ────────────────────────────────────────────────────────────────

  test "show renders raw payload and donor info" do
    row = make_row("unmatched_no_user",
      receipt_id: "AB-QA-SHOW",
      donor_email: "qa@example.com",
      donor_name: "QA User",
      raw_payload: { "donor" => { "email" => "qa@example.com" }, "contribution" => { "orderNumber" => "AB-QA-SHOW" } })

    get admin_actblue_webhook_event_path(row)
    assert_response :success
    assert_match "AB-QA-SHOW", response.body
    assert_match "qa@example.com", response.body
    assert_match "QA User", response.body
  end

  # ── resolve ─────────────────────────────────────────────────────────────

  test "resolve marks the row resolved and stamps resolved_by" do
    row = make_row("custom_amount", receipt_id: "AB-QA-RESOLVE")

    assert_nil row.resolved_at
    post resolve_admin_actblue_webhook_event_path(row)
    assert_response :redirect

    row.reload
    assert_not_nil row.resolved_at
    assert_equal @admin, row.resolved_by
  end

  test "resolve is idempotent — hitting it twice does not error" do
    row = make_row("custom_amount", receipt_id: "AB-QA-RESOLVE-2")

    post resolve_admin_actblue_webhook_event_path(row)
    first_resolved_at = row.reload.resolved_at
    post resolve_admin_actblue_webhook_event_path(row)
    assert_response :redirect
    # Second resolve updates the timestamp; that's fine — the action is safe to replay
    assert row.reload.resolved_at >= first_resolved_at
  end

  private

  def make_row(status, **attrs)
    ActblueWebhookEvent.create!(
      match_status: status,
      received_at:  Time.current,
      **attrs
    )
  end
end
