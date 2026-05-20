require "test_helper"

class Admin::GenericEmailRunsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "create persists run and redirects to builder" do
    assert_difference -> { GenericEmailRun.count }, 1 do
      post admin_generic_email_runs_path, params: {
        generic_email_run: { name: "Test", audience_choice: "members_only" }
      }
    end
    run = GenericEmailRun.order(:id).last
    assert_redirected_to builder_admin_generic_email_run_path(run)
    assert_equal ["member"], run.audience_filter["membership_status"]
  end

  test "create accepts event-typed email_type and skips audience_choice resolution" do
    event = events(:launch_party)

    assert_difference -> { GenericEmailRun.count }, 1 do
      post admin_generic_email_runs_path, params: {
        generic_email_run: {
          name: "Save the Date",
          event_id: event.id,
          email_type: "save_the_date",
          audience_choice: "all"  # ignored for event-typed runs
        }
      }
    end

    run = GenericEmailRun.order(:id).last
    assert_equal "save_the_date", run.email_type
    assert_equal event.id, run.event_id
    # No membership_status narrowing when both cohorts are default — base
    # type-driven scope handles "all eligible."
    assert_nil run.audience_filter["membership_status"]
    assert_redirected_to builder_admin_generic_email_run_path(run)
  end

  test "create rejects unknown email_type and falls back to initial_invite" do
    post admin_generic_email_runs_path, params: {
      generic_email_run: { name: "Bad", email_type: "made_up_type", audience_choice: "members_only" }
    }
    run = GenericEmailRun.order(:id).last
    assert_equal "initial_invite", run.email_type
  end

  test "show redirects to builder when pending" do
    run = GenericEmailRun.create!(
      name: "Pending Run",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] }
    )
    get admin_generic_email_run_path(run)
    assert_redirected_to builder_admin_generic_email_run_path(run)
  end

  test "builder renders the shared block builder shell" do
    run = GenericEmailRun.create!(
      name: "Builder Run",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] }
    )
    get builder_admin_generic_email_run_path(run)
    assert_response :success
    assert_match(/Edit Email/, @response.body)
  end

  test "generate claims synchronously and enqueues fan-out off the request" do
    run = GenericEmailRun.create!(
      name: "Go",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] }
    )

    mock_svc = mock("email_run_generation_service")
    EmailRunGenerationService.stubs(:new).with(run).returns(mock_svc)
    # Controller must call the cheap claim! (not the expensive generate!) and
    # defer the heavy fan-out to a background job so it can redirect at once.
    mock_svc.expects(:claim!).returns(run.tap { |r| r.update!(status: "generating") })
    mock_svc.expects(:generate!).never

    assert_enqueued_with(job: EmailRunGenerationJob, args: [run.id]) do
      post generate_admin_generic_email_run_path(run)
    end
    assert_redirected_to admin_generic_email_run_path(run)
  end

  test "review renders list of user emails with rendered previews" do
    run = GenericEmailRun.create!(
      name: "Reviewing",
      email_type: "initial_invite",
      status: "ready_for_review",
      audience_filter: { "membership_status" => ["member"] },
      total_count: 1,
      generated_count: 1
    )
    UserEmail.create!(
      user: users(:admin_user),
      generic_email_run: run,
      email_type: "generic",
      status: "generated",
      generated_subject: "Hello from Garry",
      generated_body: "Thanks for being part of the list."
    )
    get review_admin_generic_email_run_path(run)
    assert_response :success
    # Hotwire reviewer shows the recipient list on first render; subject/body
    # are in the detail frame which loads on click. Just assert the user is in
    # the list and the run name is in the header.
    assert_match(/Reviewing/, @response.body)
    assert_match(users(:admin_user).email_address, @response.body)
  end

  test "show redirects non-pending run to review" do
    run = GenericEmailRun.create!(
      name: "Done",
      email_type: "initial_invite",
      status: "ready_for_review",
      audience_filter: { "membership_status" => ["member"] }
    )
    get admin_generic_email_run_path(run)
    assert_redirected_to review_admin_generic_email_run_path(run)
  end

  test "generate returns 422 on empty audience" do
    run = GenericEmailRun.create!(
      name: "Empty",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: {}
    )

    mock_svc = mock("email_run_generation_service")
    EmailRunGenerationService.stubs(:new).returns(mock_svc)
    # Empty audience is caught by the cheap claim! check, before any job is
    # enqueued — so the admin still gets a synchronous 422 / builder flash.
    mock_svc.expects(:claim!).raises(EmailRunGenerationService::EmptyAudienceError, "No eligible recipients.")

    assert_no_enqueued_jobs(only: EmailRunGenerationJob) do
      post generate_admin_generic_email_run_path(run), as: :json
    end
    assert_response :unprocessable_entity
  end

  test "update_subject persists static_subject on a pending run" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "pending", audience_filter: {})

    patch update_subject_admin_generic_email_run_path(run),
          params: { static_subject: "  My Subject  " },
          as: :turbo_stream

    assert_response :no_content
    assert_equal "My Subject", run.reload.static_subject
  end

  test "update_subject clears static_subject when blank string sent" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "pending", audience_filter: {}, static_subject: "Old Subject")

    patch update_subject_admin_generic_email_run_path(run),
          params: { static_subject: "" },
          as: :turbo_stream

    assert_response :no_content
    assert_nil run.reload.static_subject
  end

  test "update_subject rejects update when run is not pending" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "ready_for_review", audience_filter: {})

    patch update_subject_admin_generic_email_run_path(run),
          params: { static_subject: "Should not save" },
          as: :turbo_stream

    assert_response :unprocessable_entity
    assert_nil run.reload.static_subject
  end

  test "update_subject returns 422 when subject exceeds 200 chars" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "pending", audience_filter: {})

    patch update_subject_admin_generic_email_run_path(run),
          params: { static_subject: "a" * 201 },
          as: :turbo_stream

    assert_response :unprocessable_entity
    assert_nil run.reload.static_subject
  end

  test "archive soft-deletes the run and redirects" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "ready_for_review", audience_filter: {})

    post archive_admin_generic_email_run_path(run)

    assert_redirected_to admin_email_runs_path(type: "generic_email")
    assert_not_nil run.reload.deleted_at
  end

  test "archive blocks runs in non-terminal status" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "generating", audience_filter: {})

    post archive_admin_generic_email_run_path(run)

    assert_redirected_to admin_email_runs_path(type: "generic_email")
    assert_match(/Cannot archive/, flash[:alert])
    assert_nil run.reload.deleted_at
  end

  test "archive succeeds for event-typed run whose event was deleted" do
    event = events(:launch_party)
    run = GenericEmailRun.create!(name: "x", email_type: "save_the_date", status: "sent", event: event, audience_filter: {})
    # Simulate the event being deleted out from under us. We update_columns to
    # bypass the FK / belongs_to check on the run side.
    run.update_columns(event_id: nil)

    post archive_admin_generic_email_run_path(run)

    assert_redirected_to admin_email_runs_path(type: "generic_email")
    assert_not_nil run.reload.deleted_at
  end

  test "restore clears deleted_at" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "sent", audience_filter: {}, deleted_at: 1.day.ago)

    post restore_admin_generic_email_run_path(run)

    assert_redirected_to admin_email_runs_path(type: "generic_email", filter: "archived")
    assert_nil run.reload.deleted_at
  end

  test "archive requires admin auth" do
    run = GenericEmailRun.create!(name: "x", email_type: "initial_invite", status: "sent", audience_filter: {})
    delete session_path # log out

    post archive_admin_generic_email_run_path(run)

    assert_response :redirect
    assert_nil run.reload.deleted_at
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
