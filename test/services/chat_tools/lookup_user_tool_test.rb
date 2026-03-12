require "test_helper"

class ChatTools::LookupUserToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::LookupUserTool.new(user: @admin)
    @member_tool = ChatTools::LookupUserTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "query" => "test" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "only available to admin"
  end

  # ─────────────────────────────────────────────────────────
  # Search Modes
  # ─────────────────────────────────────────────────────────

  test "numeric input finds user by ID" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, @member.name
    assert_includes result, @member.email_address
  end

  test "email input finds user by email" do
    result = @admin_tool.call({ "query" => @member.email_address })
    assert_includes result, @member.name
  end

  test "name input searches by ILIKE returns up to 5" do
    # Search for a partial name that matches our fixture users
    result = @admin_tool.call({ "query" => "User" })
    # Should return a table with multiple matches
    refute_includes result, "No users found"
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "user not found returns message" do
    result = @admin_tool.call({ "query" => "999999" })
    assert_includes result, "No users found"
  end

  test "user with nil membership handled safely" do
    user_without_membership = User.create!(
      name: "No Membership User",
      email_address: "nomembership@test.com",
      password: "password123"
    )
    result = @admin_tool.call({ "query" => user_without_membership.id.to_s })
    assert_includes result, "No application"
  ensure
    user_without_membership&.destroy
  end

  test "SQL injection chars in name input prevented" do
    result = @admin_tool.call({ "query" => "%_" })
    assert_includes result, "No users found"
  end

  # ─────────────────────────────────────────────────────────
  # Profile Section
  # ─────────────────────────────────────────────────────────

  test "result includes name email membership status" do
    result = @admin_tool.call({ "query" => @admin.id.to_s })
    assert_includes result, @admin.name
    assert_includes result, @admin.email_address
    assert_includes result, "Membership"
  end

  test "profile shows city and district when present" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "San Francisco"
    assert_includes result, "District"
    assert_includes result, "8"
  end

  # ─────────────────────────────────────────────────────────
  # Blocked Status
  # ─────────────────────────────────────────────────────────

  test "blocked user shows BLOCKED warning" do
    blocked = users(:blocked_user)
    result = @admin_tool.call({ "query" => blocked.id.to_s })
    assert_includes result, "BLOCKED"
  end

  test "non-blocked user does not show BLOCKED" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "BLOCKED"
  end

  # ─────────────────────────────────────────────────────────
  # Screening Detail
  # ─────────────────────────────────────────────────────────

  test "user with screening shows score flags and recommendation" do
    applicant = users(:applicant_user)
    screening = ApplicantScreening.create!(
      user: applicant,
      affinity_score: 72,
      screening_status: "completed",
      admin_summary: "Strong applicant with civic engagement",
      flags: [{ "severity" => "low", "category" => "political", "detail" => "Partisan language detected" }]
    )

    result = @admin_tool.call({ "query" => applicant.id.to_s })
    assert_includes result, "Screening"
    assert_includes result, "72"
    assert_includes result, "approve"
    assert_includes result, "Strong applicant"
    assert_includes result, "Partisan language"
  ensure
    screening&.destroy
  end

  test "user without screening omits screening section" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "## Screening"
  end

  # ─────────────────────────────────────────────────────────
  # Block List Matches
  # ─────────────────────────────────────────────────────────

  test "block list matches shown when present" do
    blocked_account = OpenStruct.new(username: "badactor")
    match = BlockListMatcher::Match.new(
      blocked_account: blocked_account,
      confidence: "high",
      match_type: "x_handle"
    )
    BlockListMatcher.stubs(:check_user).returns([match])

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "Block List Matches"
    assert_includes result, "high"
    assert_includes result, "x_handle"
    assert_includes result, "@badactor"
  end

  test "no block list matches omits section" do
    BlockListMatcher.stubs(:check_user).returns([])

    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "Block List Matches"
  end

  test "block list error shows unavailable message" do
    BlockListMatcher.stubs(:check_user).raises(StandardError.new("DB timeout"))

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "Block list check unavailable"
  end

  # ─────────────────────────────────────────────────────────
  # Social Connections
  # ─────────────────────────────────────────────────────────

  test "social connections shown for user with active connections" do
    garry = users(:garry_tan)
    result = @admin_tool.call({ "query" => garry.id.to_s })
    assert_includes result, "Social Connections"
    assert_includes result, "garrytan"
  end

  test "no social connections omits section" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "## Social Connections"
  end

  # ─────────────────────────────────────────────────────────
  # Email Engagement
  # ─────────────────────────────────────────────────────────

  test "email stats shown when available" do
    EmailEvent.stubs(:stats_for).returns({ sent: 10, delivered: 9, opened: 5, clicked: 2, bounced: 0, complained: 0 })
    EmailEvent.stubs(:currently_bounced_emails).returns(Set.new)

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "Email Engagement"
    assert_includes result, "Sent:** 10"
    assert_includes result, "Opened:** 5"
  end

  test "bounced email shows warning" do
    EmailEvent.stubs(:stats_for).returns({ sent: 10, delivered: 5, opened: 0, clicked: 0, bounced: 3, complained: 0 })
    EmailEvent.stubs(:currently_bounced_emails).returns(Set.new([@member.email_address]))

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "CURRENTLY BOUNCED"
  end

  test "email stats error omits section silently" do
    EmailEvent.stubs(:stats_for).raises(StandardError.new("DB error"))

    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "Email Engagement"
    # Should still include other sections
    assert_includes result, @member.name
  end

  test "zero email stats omits section" do
    EmailEvent.stubs(:stats_for).returns({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0 })

    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "Email Engagement"
  end

  # ─────────────────────────────────────────────────────────
  # Application Essays
  # ─────────────────────────────────────────────────────────

  test "essays shown for user with membership" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "Application Essays"
    assert_includes result, "Why join"
  end

  test "essays omitted for user without membership" do
    user_without_membership = User.create!(
      name: "No Essays User",
      email_address: "noessays@test.com",
      password: "password123"
    )
    result = @admin_tool.call({ "query" => user_without_membership.id.to_s })
    refute_includes result, "Application Essays"
  ensure
    user_without_membership&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Activity
  # ─────────────────────────────────────────────────────────

  test "activity section shows device and chat counts when present" do
    # Stub device_sightings and chat_conversations on the user
    mock_sightings = mock("sightings")
    mock_sightings.stubs(:select).returns(mock_sightings)
    mock_sightings.stubs(:distinct).returns(mock_sightings)
    mock_sightings.stubs(:count).returns(2)

    mock_conversations = mock("conversations")
    mock_conversations.stubs(:count).returns(3)
    mock_conversations.stubs(:joins).returns(mock_conversations)

    User.any_instance.stubs(:device_sightings).returns(mock_sightings)
    User.any_instance.stubs(:chat_conversations).returns(mock_conversations)

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "Activity"
    assert_includes result, "Devices:** 2"
    assert_includes result, "Chat:** 3 conversations"
  end

  test "multiple devices shows warning" do
    mock_sightings = mock("sightings")
    mock_sightings.stubs(:select).returns(mock_sightings)
    mock_sightings.stubs(:distinct).returns(mock_sightings)
    mock_sightings.stubs(:count).returns(5)

    mock_conversations = mock("conversations")
    mock_conversations.stubs(:count).returns(0)

    User.any_instance.stubs(:device_sightings).returns(mock_sightings)
    User.any_instance.stubs(:chat_conversations).returns(mock_conversations)

    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "multiple devices"
  end

  test "zero activity omits section" do
    mock_sightings = mock("sightings")
    mock_sightings.stubs(:select).returns(mock_sightings)
    mock_sightings.stubs(:distinct).returns(mock_sightings)
    mock_sightings.stubs(:count).returns(0)

    mock_conversations = mock("conversations")
    mock_conversations.stubs(:count).returns(0)

    User.any_instance.stubs(:device_sightings).returns(mock_sightings)
    User.any_instance.stubs(:chat_conversations).returns(mock_conversations)

    result = @admin_tool.call({ "query" => @member.id.to_s })
    refute_includes result, "## Activity"
  end

  # ─────────────────────────────────────────────────────────
  # Admin Link
  # ─────────────────────────────────────────────────────────

  test "result includes admin profile link" do
    result = @admin_tool.call({ "query" => @member.id.to_s })
    assert_includes result, "/admin/users/#{@member.id}"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::LookupUserTool.to_tool_definition
    assert_equal "lookup_user", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["query"], defn[:input_schema][:required]
  end
end
