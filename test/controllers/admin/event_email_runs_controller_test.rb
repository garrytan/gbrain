require "test_helper"

class Admin::EventEmailRunsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
    @run = event_email_runs(:ready_event_run)
    sign_in_as @admin

    # Stub generation service so create doesn't hit LLMs. Also stub
    # eligible_users because EmailRunRecipientResolver (used by the preview
    # body partial on the builder page) calls service.send(:eligible_users)
    # for EventEmailRun. Without this, any test that GETs the builder fails
    # with mocha's "unexpected invocation" because the resolver is invoked
    # as a side effect of rendering the preview.
    @mock_gen_service = mock("event_email_generation_service")
    @mock_gen_service.stubs(:eligible_users).returns([])
    EventEmailGenerationService.stubs(:new).returns(@mock_gen_service)

    # Stub ResendBatchSender for retry_failed
    ResendBatchSender.stubs(:retry_failed!).returns({ sent: 0, failed: 0, skipped: 0, errors: [] })
  end

  # ─── Index ──────────────────────────────────────────────

  test "index redirects to unified email runs page" do
    get admin_event_email_runs_path(@event)
    assert_redirected_to admin_email_runs_path(type: "event_email", event_id: @event.id)
  end

  # ─── Create (HTML) ─────────────────────────────────────

  test "create initial_invite builds draft and redirects to builder" do
    @mock_gen_service.expects(:generate!).never

    assert_difference -> { EventEmailRun.count }, 1 do
      post admin_event_email_runs_path(@event), params: {
        email_type: "initial_invite",
        special_instructions: "Be friendly"
      }
    end

    run = EventEmailRun.order(:id).last
    assert_equal "pending", run.status
    assert run.blocks.any? { |b| b["type"] == "ai" }, "default blocks should include an ai block"
    assert_redirected_to builder_admin_event_email_run_path(@event, run)
  end

  test "create handles errors with redirect and alert" do
    # "totally_invalid" isn't block-based so the controller falls through to
    # the generation service path. Stub the mock to raise a StandardError
    # subclass so the controller's `rescue => e` actually catches it and
    # redirects with an alert (Mocha::ExpectationError inherits from
    # Exception, NOT StandardError, so relying on unexpected-invocation would
    # escape the rescue and fail the test).
    @mock_gen_service.stubs(:generate!).raises(StandardError, "invalid email_type")

    post admin_event_email_runs_path(@event), params: {
      email_type: "totally_invalid"
    }
    assert_response :redirect
  end

  # ─── Create (JSON) ─────────────────────────────────────

  test "create JSON format returns draft run data for block-based types" do
    @mock_gen_service.expects(:generate!).never

    post admin_event_email_runs_path(@event), params: {
      email_type: "follow_up"
    }, as: :json

    assert_response :success
    data = JSON.parse(response.body)
    run = EventEmailRun.find(data["id"])
    assert_equal "pending", run.status
  end

  test "builder action renders shared block builder" do
    run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "pending",
      total_count: 0,
      triggered_by: "manual",
      blocks: [
        { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "say hi" }
      ]
    )
    get builder_admin_event_email_run_path(@event, run)
    assert_response :success
    assert_match(/Edit Email/, @response.body)
  end

  # ─── Create (Static Content) ────────────────────────────

  test "create passes static_subject and static_body for static_content" do
    mock_run = EventEmailRun.create!(
      event: @event,
      email_type: "static_content",
      status: "generating",
      static_subject: "Tickets live for {{event_name}}",
      static_body: "{{first_name}}, tickets are live.",
      total_count: 10,
      triggered_by: "manual",
      generation_started_at: Time.current
    )
    @mock_gen_service.expects(:generate!).with(
      @event,
      email_type: "static_content",
      audience: "all",
      special_instructions: nil,
      static_subject: "Tickets live for {{event_name}}",
      static_body: "{{first_name}}, tickets are live.",
      triggered_by: "manual",
      limit: nil
    ).returns(mock_run)

    post admin_event_email_runs_path(@event), params: {
      email_type: "static_content",
      static_subject: "Tickets live for {{event_name}}",
      static_body: "{{first_name}}, tickets are live."
    }

    assert_redirected_to admin_event_email_run_path(@event, mock_run)
  end

  test "create rejects static_content without subject" do
    @mock_gen_service.expects(:generate!).never

    post admin_event_email_runs_path(@event), params: {
      email_type: "static_content",
      static_body: "body only"
    }

    assert_redirected_to admin_email_runs_path(type: "event_email", event_id: @event.id)
    assert_match(/Subject is required/, flash[:alert])
  end

  test "create rejects static_content without body" do
    @mock_gen_service.expects(:generate!).never

    post admin_event_email_runs_path(@event), params: {
      email_type: "static_content",
      static_subject: "subject only"
    }

    assert_redirected_to admin_email_runs_path(type: "event_email", event_id: @event.id)
    assert_match(/Body is required/, flash[:alert])
  end

  # ─── Show ──────────────────────────────────────────────

  test "show returns success" do
    get admin_event_email_run_path(@event, @run)
    assert_response :success
  end

  # ─── Generation Status ─────────────────────────────────

  test "generation_status returns progress JSON" do
    # Create some user_emails on this run to test counting
    UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "Test",
      generated_body: "Test body",
      user_context: {},
      post_data: {}
    )
    UserEmail.create!(
      event_email_run: @run,
      user: users(:admin_user),
      email_type: "event_initial_invite",
      status: "failed",
      error_message: "LLM timeout",
      user_context: {},
      post_data: {}
    )

    get generation_status_admin_event_email_run_path(@event, @run), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_equal "ready_for_review", data["status"]
    assert_equal @run.total_count, data["total_count"]
    assert data.key?("generated_count")
    assert data.key?("progress")
    assert data.key?("complete")
    assert_equal 1, data["failed_count"]
  end

  # ─── Send Queued ───────────────────────────────────────

  test "send_queued marks run as sending and enqueues job" do
    assert_enqueued_with(job: EventEmailRunSendJob, args: [@run.id]) do
      post send_queued_admin_event_email_run_path(@event, @run), as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "sending", data["status"]

    @run.reload
    assert_equal "sending", @run.status
  end

  test "send_queued HTML redirects after marking sending" do
    assert_enqueued_with(job: EventEmailRunSendJob, args: [@run.id]) do
      post send_queued_admin_event_email_run_path(@event, @run)
    end

    assert_redirected_to admin_event_email_run_path(@event, @run)
    assert_match "Sending", flash[:notice]
    @run.reload
    assert_equal "sending", @run.status
  end

  test "send_queued returns 422 if run is not ready_for_review" do
    @run.update!(status: "sent", sent_at: Time.current)
    post send_queued_admin_event_email_run_path(@event, @run), as: :json
    assert_response :unprocessable_entity
    data = JSON.parse(response.body)
    assert data["error"].present?
  end

  test "send_queued reverts status if enqueue fails" do
    EventEmailRunSendJob.stubs(:perform_later).raises(RuntimeError, "queue unavailable")

    assert_raises(RuntimeError) do
      post send_queued_admin_event_email_run_path(@event, @run), as: :json
    end

    @run.reload
    assert_equal "ready_for_review", @run.status
  end

  test "send_queued twice returns 422 on second call (atomic claim)" do
    post send_queued_admin_event_email_run_path(@event, @run), as: :json
    assert_response :success

    post send_queued_admin_event_email_run_path(@event, @run), as: :json
    assert_response :unprocessable_entity
    data = JSON.parse(response.body)
    assert data["error"].include?("not ready to send")
  end

  # ─── Retry Failed ──────────────────────────────────────

  test "retry_failed delegates to ResendBatchSender" do
    # Create a failed email on this run
    UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "failed",
      error_message: "Resend timeout",
      user_context: {},
      post_data: {}
    )

    ResendBatchSender.expects(:retry_failed!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })

    post retry_failed_admin_event_email_run_path(@event, @run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal 1, data["sent"]
  end

  # ─── Approve All ───────────────────────────────────────

  test "approve_all marks generated emails as approved" do
    email1 = UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "Invite 1",
      generated_body: "Body 1",
      user_context: {},
      post_data: {}
    )
    email2 = UserEmail.create!(
      event_email_run: @run,
      user: users(:admin_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "Invite 2",
      generated_body: "Body 2",
      user_context: {},
      post_data: {}
    )

    post approve_all_admin_event_email_run_path(@event, @run), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_equal 2, data["approved"]
    assert_equal 2, data["total_approved"]

    email1.reload
    email2.reload
    assert_equal "approved", email1.status
    assert_equal "approved", email2.status
    assert_not_nil email1.approved_at
    assert_not_nil email2.approved_at
  end

  # ─── Regenerate ────────────────────────────────────────

  test "regenerate resets emails and re-queues jobs" do
    email = UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "Old subject",
      generated_body: "Old body",
      user_context: {},
      post_data: {}
    )

    assert_enqueued_with(job: EventEmailGenerationJob) do
      post regenerate_admin_event_email_run_path(@event, @run), as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]

    email.reload
    assert_equal "pending", email.status
    assert_nil email.generated_subject
    assert_nil email.generated_body

    @run.reload
    assert_equal "generating", @run.status
    assert_equal 0, @run.generated_count
  end

  test "regenerate HTML redirects back" do
    UserEmail.create!(
      event_email_run: @run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "generated",
      generated_subject: "Subject",
      generated_body: "Body",
      user_context: {},
      post_data: {}
    )

    post regenerate_admin_event_email_run_path(@event, @run)

    assert_redirected_to admin_event_email_run_path(@event, @run)
    assert_match "Regenerating", flash[:notice]
  end

  # ─── Archive / Restore ─────────────────────────────────

  test "archive soft-deletes the run" do
    assert_nil @run.deleted_at

    post archive_admin_event_email_run_path(@event, @run)

    @run.reload
    assert_not_nil @run.deleted_at
    assert_match "archived", flash[:notice]
  end

  test "restore un-deletes the run" do
    @run.soft_delete!
    assert_not_nil @run.deleted_at

    post restore_admin_event_email_run_path(@event, @run)

    @run.reload
    assert_nil @run.deleted_at
    assert_match "restored", flash[:notice]
  end

  # ─── Email Run Gating ─────────────────────────────────

  test "create blocks invite-type emails when event time is TBD" do
    @event.update!(time_tbd: true)

    post admin_event_email_runs_path(@event), params: { email_type: "initial_invite" }
    assert_redirected_to admin_email_runs_path(type: "event_email", event_id: @event.id)
    assert_match "confirmed time", flash[:alert]
  end

  test "create blocks invite-type emails when location not confirmed" do
    @event.update!(time_tbd: false, location_confirmed: false)

    post admin_event_email_runs_path(@event), params: { email_type: "follow_up" }
    assert_redirected_to admin_email_runs_path(type: "event_email", event_id: @event.id)
    assert_match "confirmed venue address", flash[:alert]
  end

  test "create allows save_the_date when event time is TBD" do
    @event.update!(time_tbd: true, location_confirmed: false)
    mock_run = EventEmailRun.create!(
      event: @event, email_type: "save_the_date", status: "generating",
      total_count: 1, triggered_by: "manual", generation_started_at: Time.current
    )
    @mock_gen_service.expects(:generate!).returns(mock_run)

    post admin_event_email_runs_path(@event), params: { email_type: "save_the_date" }
    assert_redirected_to admin_event_email_run_path(@event, mock_run)
  end

  test "create allows invite-type emails when event is fully ready" do
    @event.update!(time_tbd: false, location_confirmed: true, location: "The Pearl, SF")
    # initial_invite is block-based now: create! builds a draft run and
    # redirects to the builder. The generation service is NOT invoked inline.
    @mock_gen_service.expects(:generate!).never

    assert_difference -> { EventEmailRun.count }, 1 do
      post admin_event_email_runs_path(@event), params: { email_type: "initial_invite" }
    end
    run = EventEmailRun.order(:id).last
    assert_equal "pending", run.status
    assert_redirected_to builder_admin_event_email_run_path(@event, run)
  end

  # ─── Authorization ─────────────────────────────────────

  test "non-admin is blocked from index" do
    sign_out
    sign_in_as users(:verified_user)

    get admin_event_email_runs_path(@event)
    # Non-admins get redirected to root before the index redirect fires
    assert_redirected_to root_path
  end

  test "non-admin is blocked from create" do
    sign_out
    sign_in_as users(:verified_user)

    post admin_event_email_runs_path(@event), params: { email_type: "initial_invite" }
    assert_redirected_to root_path
  end

  # ─── Generate (block-based) ────────────────────────────

  test "generate delegates to EmailRunGenerationService and redirects to run" do
    run = EventEmailRun.new(
      event: @event,
      email_type: "initial_invite",
      audience: "all",
      status: "pending",
      total_count: 0,
      triggered_by: "manual"
    )
    run.blocks = run.default_blocks_for(@event)
    run.save!

    mock_svc = mock("email_run_generation_service")
    EmailRunGenerationService.stubs(:new).with(run).returns(mock_svc)
    mock_svc.expects(:generate!).returns(run.tap { |r| r.update!(status: "generating", total_count: 3) })

    post generate_admin_event_email_run_path(@event, run)
    assert_redirected_to admin_event_email_run_path(@event, run)
  end

  test "generate returns 422 on empty audience" do
    run = EventEmailRun.new(
      event: @event,
      email_type: "initial_invite",
      audience: "all",
      status: "pending",
      total_count: 0,
      triggered_by: "manual"
    )
    run.blocks = run.default_blocks_for(@event)
    run.save!

    mock_svc = mock("email_run_generation_service")
    EmailRunGenerationService.stubs(:new).returns(mock_svc)
    mock_svc.expects(:generate!).raises(EmailRunGenerationService::EmptyAudienceError, "No eligible recipients.")

    post generate_admin_event_email_run_path(@event, run), as: :json
    assert_response :unprocessable_entity
  end
end
