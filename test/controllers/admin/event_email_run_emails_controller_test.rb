require "test_helper"

class Admin::EventEmailRunEmailsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
    @run = event_email_runs(:ready_event_run)
    sign_in_as @admin

    # Create inline user_emails on the event email run
    @email_generated = UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "You're invited to Launch Party",
      generated_body: "Hi Verified - come celebrate with us.\n\n-Garry",
      user_context: { "first_name" => "Verified", "membership_status" => "active" },
      post_data: {},
      generated_at: 1.hour.ago
    )
    @email_pending = UserEmail.create!(
      event_email_run: @run,
      user: users(:admin_user),
      email_type: "event_initial_invite",
      status: "pending",
      user_context: { "first_name" => "Admin" },
      post_data: {}
    )

    # Stub send service to avoid real email delivery
    EventEmailRunSendService.any_instance.stubs(:send_single!)
  end

  # ─── Index ──────────────────────────────────────────────

  test "index returns email list with counts JSON" do
    get admin_event_email_run_emails_path(@event, @run), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert data.key?("items"), "Expected items key"
    assert data.key?("counts"), "Expected counts key"
    assert_kind_of Array, data["items"]
    assert data["items"].size >= 2

    item = data["items"].first
    assert item.key?("id")
    assert item.key?("user_name")
    assert item.key?("user_email")
    assert item.key?("status")

    %w[to_review skipped sent all].each do |key|
      assert data["counts"].key?(key), "Expected counts to have '#{key}'"
    end
  end

  test "index filters by to_review status" do
    get admin_event_email_run_emails_path(@event, @run, filter: "to_review"), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    data["items"].each do |item|
      assert_includes %w[pending generating generated approved sending], item["status"],
        "Expected only to_review statuses"
    end
  end

  test "index searches by user name" do
    get admin_event_email_run_emails_path(@event, @run, q: "Verified"), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert data["items"].any? { |i| i["user_name"].include?("Verified") },
      "Expected search to find user by name"
  end

  # ─── Show ──────────────────────────────────────────────

  test "show returns full detail JSON" do
    get admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_equal @email_generated.id, data["id"]
    assert_equal "generated", data["status"]
    assert_equal "You're invited to Launch Party", data["generated_subject"]
    assert data.key?("user_context")
    assert data.key?("generated_body")
    assert data.key?("delivery_events")
    assert_kind_of Array, data["delivery_events"]
  end

  # ─── Update ────────────────────────────────────────────

  test "update saves final subject and body" do
    patch admin_event_email_run_email_path(@event, @run, @email_generated), params: {
      final_subject: "Edited subject",
      final_body: "Edited body text"
    }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data["edited"]

    @email_generated.reload
    assert_equal "Edited subject", @email_generated.final_subject
    assert_equal "Edited body text", @email_generated.final_body
  end

  # ─── Approve ───────────────────────────────────────────

  test "approve marks email as approved and increments counter" do
    initial_approved = @run.approved_count

    post approve_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "approved", data["status"]

    @email_generated.reload
    assert_equal "approved", @email_generated.status
    assert_not_nil @email_generated.approved_at

    @run.reload
    assert_equal initial_approved + 1, @run.approved_count
  end

  # ─── Skip ──────────────────────────────────────────────

  test "skip marks email as skipped" do
    post skip_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "skipped", data["status"]

    @email_generated.reload
    assert_equal "skipped", @email_generated.status
  end

  test "skip from approved decrements approved_count" do
    @email_generated.update!(status: "approved")
    @run.update_column(:approved_count, 1)

    post skip_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    @email_generated.reload
    assert_equal "skipped", @email_generated.status

    @run.reload
    assert_equal 0, @run.approved_count
  end

  # ─── Unskip ────────────────────────────────────────────

  test "unskip changes skipped email to generated" do
    @email_generated.update!(status: "skipped")

    post unskip_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "generated", data["status"]

    @email_generated.reload
    assert_equal "generated", @email_generated.status
  end

  # ─── Send Single ───────────────────────────────────────

  test "send_single sets sending status and calls send service" do
    EventEmailRunSendService.any_instance.expects(:send_single!).with(@email_generated).once

    post send_single_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "sending", data["status"]

    @email_generated.reload
    assert_equal "sending", @email_generated.status
    assert_not_nil @email_generated.approved_at
  end

  # ─── Regenerate ────────────────────────────────────────

  test "regenerate resets email and enqueues generation job" do
    EventEmailGenerationJob.expects(:perform_later).with(@email_generated.id).once

    post regenerate_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "pending", data["status"]

    @email_generated.reload
    assert_equal "pending", @email_generated.status
    assert_nil @email_generated.generated_subject
    assert_nil @email_generated.generated_body
  end

  # ─── Regenerate failed email ───────────────────────────

  test "regenerate works on failed email" do
    @email_generated.update!(
      status: "failed",
      error_message: "Stuck in generating for >15 minutes (auto-recovered)",
      generated_subject: nil,
      generated_body: nil
    )

    EventEmailGenerationJob.expects(:perform_later).with(@email_generated.id).once

    post regenerate_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "pending", data["status"]

    @email_generated.reload
    assert_equal "pending", @email_generated.status
    assert_nil @email_generated.error_message
  end

  # ─── Skip failed email ───────────────────────────────

  test "skip works on failed email and clears error_message" do
    @email_generated.update!(
      status: "failed",
      error_message: "Stuck in generating for >15 minutes (auto-recovered)"
    )

    post skip_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "skipped", data["status"]

    @email_generated.reload
    assert_equal "skipped", @email_generated.status
    assert_nil @email_generated.error_message
  end

  # ─── Reset ─────────────────────────────────────────────

  test "reset clears final fields" do
    @email_generated.update!(
      final_subject: "Edited",
      final_body: "Edited body",
      diff: "some diff"
    )

    post reset_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal false, data["edited"]

    @email_generated.reload
    assert_nil @email_generated.final_subject
    assert_nil @email_generated.final_body
    assert_nil @email_generated.diff
  end

  # ─── Preview ─────────────────────────────────────────────

  test "preview renders email body as HTML" do
    post preview_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("html"), "Expected html key in response"
  end

  test "preview accepts custom body param" do
    post preview_admin_event_email_run_email_path(@event, @run, @email_generated),
      params: { body: "Custom preview body" }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("html")
  end

  test "preview returns empty html for blank body" do
    @email_generated.update!(generated_body: nil)

    post preview_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "", data["html"]
  end

  # ─── Authorization ─────────────────────────────────────

  test "non-admin is blocked from index" do
    sign_out
    sign_in_as users(:verified_user)

    get admin_event_email_run_emails_path(@event, @run), as: :json
    assert_redirected_to root_path
  end

  test "non-admin is blocked from approve" do
    sign_out
    sign_in_as users(:verified_user)

    post approve_admin_event_email_run_email_path(@event, @run, @email_generated), as: :json
    assert_redirected_to root_path
  end
end
