require "test_helper"

class Admin::Events::YouShouldMeetControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @event = events(:launch_party)
  end

  test "show renders successfully" do
    get admin_event_you_should_meet_path(@event)
    assert_response :success
  end

  test "show displays groups when they exist" do
    group = @event.event_meeting_groups.create!(
      name: "Test Group",
      connection_theme: "Testing together",
      talking_points: ["Talk about tests"],
      member_profiles: [{ "user_id" => @admin.id, "name" => @admin.name, "summary" => "Great tester" }]
    )

    get admin_event_you_should_meet_path(@event)
    assert_response :success
    assert_select "h3", "Test Group"
  end

  test "generation_status returns JSON" do
    get generation_status_admin_event_you_should_meet_path(@event), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "idle", json["status"]
    assert json["group_count"].is_a?(Integer)
  end

  test "generation_status includes progress message" do
    @event.update!(you_should_meet_status: "validating", you_should_meet_progress: "Validating clusters (attempt 2/3): 5 missing")
    get generation_status_admin_event_you_should_meet_path(@event), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "validating", json["status"]
    assert_equal "Validating clusters (attempt 2/3): 5 missing", json["message"]
  end

  test "generate enqueues job and redirects" do
    assert_enqueued_with(job: YouShouldMeetGenerateJob) do
      post generate_admin_event_you_should_meet_path(@event)
    end
    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_equal "generating", @event.reload.you_should_meet_status
  end

  test "approve_email updates status to approved" do
    email = event_meeting_emails(:admin_user_ysm_email)
    post approve_email_admin_event_you_should_meet_path(@event, email_id: email.id)
    assert_equal "approved", email.reload.status
  end

  test "send_email marks sending and enqueues mail job" do
    email = event_meeting_emails(:admin_user_ysm_email)
    email.update!(status: "approved")

    assert_enqueued_with(job: YouShouldMeetMailJob) do
      post send_email_admin_event_you_should_meet_path(@event, email_id: email.id)
    end
    assert_equal "sending", email.reload.status
  end

  test "approve_all updates all draft emails" do
    email = event_meeting_emails(:admin_user_ysm_email)
    assert_equal "draft", email.status

    post approve_all_admin_event_you_should_meet_path(@event)
    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_equal "approved", email.reload.status
  end

  test "send_all enqueues jobs for all approved emails" do
    email = event_meeting_emails(:admin_user_ysm_email)
    email.update!(status: "approved")

    assert_enqueued_with(job: YouShouldMeetMailJob) do
      post send_all_admin_event_you_should_meet_path(@event)
    end
    assert_equal "sending", email.reload.status
  end

  test "group_print renders with minimal layout" do
    group = event_meeting_groups(:housing_builders)
    get group_print_admin_event_you_should_meet_path(@event, id: group.id)
    assert_response :success
    assert_select ".print-page"
  end
end
