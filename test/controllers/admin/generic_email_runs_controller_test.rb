require "test_helper"

class Admin::GenericEmailRunsControllerTest < ActionDispatch::IntegrationTest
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

  test "generate delegates to EmailRunGenerationService" do
    run = GenericEmailRun.create!(
      name: "Go",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] }
    )

    mock_svc = mock("email_run_generation_service")
    EmailRunGenerationService.stubs(:new).with(run).returns(mock_svc)
    mock_svc.expects(:generate!).returns(run.tap { |r| r.update!(status: "generating", total_count: 5) })

    post generate_admin_generic_email_run_path(run)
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
    mock_svc.expects(:generate!).raises(EmailRunGenerationService::EmptyAudienceError, "No eligible recipients.")

    post generate_admin_generic_email_run_path(run), as: :json
    assert_response :unprocessable_entity
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
