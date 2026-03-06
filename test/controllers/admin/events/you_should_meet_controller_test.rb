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

  test "generate saves group_size and custom_instructions" do
    post generate_admin_event_you_should_meet_path(@event),
      params: { group_size: 6, custom_instructions: "Separate co-founders" }

    @event.reload
    assert_equal 6, @event.ysm_group_size
    assert_equal "Separate co-founders", @event.ysm_custom_instructions
  end

  test "generate clamps group_size to valid range" do
    post generate_admin_event_you_should_meet_path(@event), params: { group_size: 100 }
    assert_equal 20, @event.reload.ysm_group_size

    post generate_admin_event_you_should_meet_path(@event), params: { group_size: 1 }
    assert_equal 3, @event.reload.ysm_group_size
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

  test "send_all enqueues YouShouldMeetSendJob" do
    email = event_meeting_emails(:admin_user_ysm_email)
    email.update!(status: "approved")

    assert_enqueued_with(job: YouShouldMeetSendJob) do
      post send_all_admin_event_you_should_meet_path(@event)
    end
    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "Sending 1 approved emails", flash[:notice]
  end

  test "retry_failed resets failed emails to approved" do
    email = event_meeting_emails(:admin_user_ysm_email)
    email.update!(status: "failed", error_message: "Connection refused")

    post retry_failed_admin_event_you_should_meet_path(@event)
    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "1 failed emails reset to approved", flash[:notice]
    assert_equal "approved", email.reload.status
  end

  test "group_print renders with minimal layout" do
    group = event_meeting_groups(:housing_builders)
    get group_print_admin_event_you_should_meet_path(@event, id: group.id)
    assert_response :success
    assert_select ".print-page"
  end

  # ═══ suggest_move ═══

  test "suggest_move returns suggestions for valid member" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)

    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          "suggestions" => [
            { "group_id" => target.id, "group_name" => target.name, "reason" => "Great fit for education policy." }
          ]
        }
      }]
    })

    post suggest_move_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 1, json["suggestions"].size
    assert_equal target.id, json["suggestions"][0]["group_id"]
  end

  test "suggest_move returns empty when only one group exists" do
    # Delete the second group so there's nowhere to move
    event_meeting_groups(:education_reformers).destroy!
    source = event_meeting_groups(:housing_builders)

    post suggest_move_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal [], json["suggestions"]
  end

  test "suggest_move returns 404 for member not in group" do
    source = event_meeting_groups(:housing_builders)

    post suggest_move_admin_event_you_should_meet_path(@event),
      params: { user_id: 999999, source_group_id: source.id },
      as: :json

    assert_response :not_found
    json = JSON.parse(response.body)
    assert json["error"].present?
  end

  test "suggest_move handles LLM error gracefully" do
    source = event_meeting_groups(:housing_builders)

    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    post suggest_move_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_match "Failed to generate suggestions", json["error"]
  end

  test "suggest_move filters out invalid group_ids from LLM response" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)

    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          "suggestions" => [
            { "group_id" => target.id, "group_name" => target.name, "reason" => "Good fit." },
            { "group_id" => 999999, "group_name" => "Fake Group", "reason" => "Hallucinated." }
          ]
        }
      }]
    })

    post suggest_move_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 1, json["suggestions"].size
    assert_equal target.id, json["suggestions"][0]["group_id"]
  end

  # ═══ move_member ═══

  test "move_member moves member between groups and reassigns email" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)
    email = event_meeting_emails(:admin_user_ysm_email)
    stub_talking_points_llm

    assert_equal 1, source.member_profiles.size
    assert_equal 0, target.member_profiles.size
    assert_equal source.id, email.event_meeting_group_id

    post move_member_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id, target_group_id: target.id }

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "Moved Admin User to Education Reformers", flash[:notice]

    source.reload
    target.reload
    email.reload

    assert_equal 0, source.member_profiles.size
    assert_equal 1, target.member_profiles.size
    assert_equal @admin.id, target.member_profiles[0]["user_id"]
    assert_equal target.id, email.event_meeting_group_id
  end

  test "move_member rejects same-group move" do
    source = event_meeting_groups(:housing_builders)

    post move_member_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id, target_group_id: source.id }

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "same", flash[:alert]
  end

  test "move_member handles member not found" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)

    post move_member_admin_event_you_should_meet_path(@event),
      params: { user_id: 999999, source_group_id: source.id, target_group_id: target.id }

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "not found", flash[:alert]
  end

  test "move_member works when member has no email record" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)
    stub_talking_points_llm

    # Delete the email so safe nav (email&.update!) is exercised
    event_meeting_emails(:admin_user_ysm_email).destroy!

    post move_member_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id, target_group_id: target.id }

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "Moved Admin User", flash[:notice]

    source.reload
    target.reload
    assert_equal 0, source.member_profiles.size
    assert_equal 1, target.member_profiles.size
  end

  test "move_member regenerates talking points for both groups" do
    source = event_meeting_groups(:housing_builders)
    target = event_meeting_groups(:education_reformers)
    # Target needs 2+ members for regeneration to fire
    target.update!(member_profiles: [
      { "user_id" => 999, "name" => "Existing Member", "summary" => "Already here." }
    ])

    stub_talking_points_llm(["New shared talking point"])

    post move_member_admin_event_you_should_meet_path(@event),
      params: { user_id: @admin.id, source_group_id: source.id, target_group_id: target.id }

    target.reload
    assert_equal ["New shared talking point"], target.talking_points
  end

  # ═══ regenerate_talking_points ═══

  test "regenerate_talking_points updates group talking points" do
    group = event_meeting_groups(:housing_builders)
    # Add a second member so group has 2+ members
    group.update!(member_profiles: group.member_profiles + [
      { "user_id" => 999, "name" => "Second Member", "summary" => "Also here." }
    ])
    old_points = group.talking_points

    stub_talking_points_llm(["Alice and Bob both care about housing — what's your biggest win?"])

    post regenerate_talking_points_admin_event_you_should_meet_path(@event, group_id: group.id)

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "Talking points updated", flash[:notice]
    group.reload
    assert_equal ["Alice and Bob both care about housing — what's your biggest win?"], group.talking_points
    assert_not_equal old_points, group.talking_points
  end

  test "regenerate_talking_points handles LLM failure" do
    group = event_meeting_groups(:housing_builders)
    group.update!(member_profiles: group.member_profiles + [
      { "user_id" => 999, "name" => "Second Member", "summary" => "Also here." }
    ])
    old_points = group.talking_points.dup

    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    post regenerate_talking_points_admin_event_you_should_meet_path(@event, group_id: group.id)

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "Failed to generate", flash[:alert]
    group.reload
    assert_equal old_points, group.talking_points
  end

  test "regenerate_talking_points skips groups with 1 or fewer members" do
    group = event_meeting_groups(:housing_builders)
    assert_equal 1, group.member_profiles.size
    old_points = group.talking_points.dup

    post regenerate_talking_points_admin_event_you_should_meet_path(@event, group_id: group.id)

    assert_redirected_to admin_event_you_should_meet_path(@event)
    assert_match "too few members", flash[:notice]
    group.reload
    assert_equal old_points, group.talking_points
  end

  # ═══ group_show ═══

  # ═══ clear_stale_ysm_generation! ═══

  test "generation_status clears stale generating job" do
    @event.update_columns(you_should_meet_status: "generating", generation_started_at: 20.minutes.ago)
    get generation_status_admin_event_you_should_meet_path(@event), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "failed", json["status"]
    assert_equal "failed", @event.reload.you_should_meet_status
  end

  test "generation_status does not clear non-stale generating job" do
    @event.update_columns(you_should_meet_status: "generating", generation_started_at: 5.minutes.ago)
    get generation_status_admin_event_you_should_meet_path(@event), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert_equal "generating", @event.reload.you_should_meet_status
  end

  test "generation_status does not clear ready or failed jobs" do
    @event.update_columns(you_should_meet_status: "ready", generation_started_at: 20.minutes.ago)
    get generation_status_admin_event_you_should_meet_path(@event), as: :json
    assert_response :success
    assert_equal "ready", @event.reload.you_should_meet_status
  end

  # ═══ group_show ═══

  test "group_show renders successfully with member details" do
    group = event_meeting_groups(:housing_builders)
    group.update!(member_profiles: [
      { "user_id" => @admin.id, "name" => @admin.name, "tagline" => "Civic tech builder", "summary" => "Great tester" }
    ])

    get group_show_admin_event_you_should_meet_path(@event, id: group.id)
    assert_response :success
    assert_select "h1", group.name
  end

  test "group_show displays Move buttons when multiple groups exist" do
    group = event_meeting_groups(:housing_builders)
    get group_show_admin_event_you_should_meet_path(@event, id: group.id)
    assert_response :success
    assert_select "button[data-action*='member-move#open']"
  end

  test "group_show hides Move buttons when only one group exists" do
    event_meeting_groups(:education_reformers).destroy!
    group = event_meeting_groups(:housing_builders)

    get group_show_admin_event_you_should_meet_path(@event, id: group.id)
    assert_response :success
    assert_select "button[data-action*='member-move#open']", count: 0
  end

  private

  def stub_talking_points_llm(points = ["Stub talking point"])
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: { "talking_points" => points }
      }]
    })
  end
end
