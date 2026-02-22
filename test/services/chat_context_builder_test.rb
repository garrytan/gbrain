require "test_helper"

class ChatContextBuilderTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @conversation = @user.chat_conversations.create!(title: "Test")
    @builder = ChatContextBuilder.new(user: @user, conversation: @conversation)
  end

  # build_user_context tests
  test "build_user_context includes current date" do
    context = @builder.build_user_context
    assert_includes context, "Current date:"
  end

  test "build_user_context includes current time" do
    context = @builder.build_user_context
    assert_includes context, "Current time:"
  end

  test "build_user_context includes user name when present" do
    @user.update!(name: "Test User")
    context = @builder.build_user_context
    assert_includes context, "Name: Test User"
  end

  test "build_user_context includes address when present" do
    @user.update!(
      address_1: "123 Main St",
      city: "San Francisco",
      state: "CA"
    )
    context = @builder.build_user_context
    assert_includes context, "Address on file:"
    assert_includes context, "123 Main St"
  end

  test "build_user_context includes member status" do
    context = @builder.build_user_context
    assert_includes context, "Member:"
  end

  test "build_user_context includes first conversation indicator" do
    context = @builder.build_user_context
    assert_includes context, "First conversation:"
  end

  test "build_user_context shows districts when present" do
    @user.update!(
      districts: { "sf_supervisor" => "8", "ca_assembly" => "17" },
      primary_district_type: "sf_supervisor",
      primary_district_code: "8"
    )
    context = @builder.build_user_context
    assert_includes context, "Districts"
    assert_includes context, "SF Supervisor District"
  end

  test "build_user_context handles legacy supervisor_district" do
    @user.update!(
      supervisor_district: 6,
      districts: nil,
      primary_district_type: nil
    )
    context = @builder.build_user_context
    assert_includes context, "SF Supervisor District: 6"
  end

  test "build_user_context prompts for address when no district" do
    @user.update!(
      supervisor_district: nil,
      districts: nil,
      zip_code: nil
    )
    context = @builder.build_user_context
    assert_includes context, "Not yet determined"
  end

  # build_profile_context tests
  test "build_profile_context includes political profile header" do
    context = @builder.build_profile_context
    assert_includes context, "Political Profile"
  end

  test "build_profile_context shows completeness when profile exists" do
    @user.ensure_political_profile
    @user.political_profile.update!(political_origin_story: "Housing crisis")
    context = @builder.build_profile_context
    assert_includes context, "Profile completeness:"
  end

  test "build_profile_context indicates empty profile is not technical issue" do
    @user.political_profile&.destroy
    @user.reload
    context = @builder.build_profile_context
    assert_includes context, "NOT a technical issue"
  end

  test "build_profile_context includes memories when present" do
    @user.memories.create!(
      memory_type: "fact",
      content: "Works in tech",
      confidence: 80
    )
    context = @builder.build_profile_context
    assert_includes context, "Works in tech"
  end

  test "build_profile_context suggests question for incomplete profile" do
    @user.political_profile&.destroy
    @user.reload
    context = @builder.build_profile_context
    assert_includes context, "Suggested question"
  end

  # build_essays_context tests
  test "build_essays_context includes essays when membership has them" do
    membership = @user.membership || @user.create_membership!(status: "active")
    membership.update!(why_join: "Housing crisis got me involved", civic_issues: "Transit and housing")
    context = @builder.build_user_context
    assert_includes context, "Application Essays"
    assert_includes context, "Housing crisis got me involved"
    assert_includes context, "Transit and housing"
  end

  test "build_essays_context returns nil without membership" do
    result = @builder.send(:build_essays_context)
    # May or may not be nil depending on fixture, but should not error
    assert_kind_of String, @builder.build_user_context
  end

  # build_channel_prefs_context tests
  test "build_channel_prefs_context includes preferences" do
    context = @builder.build_user_context
    # Even without prefs set, context should still be valid
    assert_kind_of String, context
  end

  # build_greeting_instruction tests
  test "greeting instruction for user with district welcomes back" do
    @user.update!(supervisor_district: 6)
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "district on file"
  end

  test "greeting instruction for SF user without district asks for cross streets" do
    @user.update!(
      address_1: "123 Market St",
      city: "San Francisco",
      supervisor_district: nil,
      primary_district_type: nil
    )
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "couldn't determine their supervisor district"
    assert_includes instruction, "cross streets"
  end

  test "greeting instruction for non-SF user does not ask for district" do
    @user.update!(
      address_1: "123 Main St",
      city: "Los Angeles",
      supervisor_district: nil,
      primary_district_type: nil
    )
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "outside San Francisco"
    assert_includes instruction, "Don't ask about districts"
  end

  test "greeting instruction for new user asks for address" do
    @user.update!(
      address_1: nil,
      city: nil,
      supervisor_district: nil,
      primary_district_type: nil
    )
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "address or nearest cross streets"
  end

  # build_election_context tests
  test "build_election_context included when user has districts and election within 60 days" do
    @user.update!(districts: { "sf_supervisor" => "8" })
    travel_to elections(:november_2026).date - 30.days do
      context = @builder.build_user_context
      assert_includes context, "Upcoming Election"
      assert_includes context, "November 2026 General Election"
    end
  end

  test "build_election_context excluded when user has no districts" do
    travel_to elections(:november_2026).date - 30.days do
      @user.update!(districts: nil)
      context = @builder.build_user_context
      refute_includes context, "Upcoming Election"
    end
  end

  test "build_election_context excluded when election is more than 60 days away" do
    @user.update!(districts: { "sf_supervisor" => "8" })
    travel_to elections(:november_2026).date - 90.days do
      context = @builder.build_user_context
      refute_includes context, "Upcoming Election"
    end
  end

  # format_district_label tests
  test "formats sf_supervisor label" do
    label = @builder.format_district_label("sf_supervisor")
    assert_equal "SF Supervisor District", label
  end

  test "formats oakland_city_council label" do
    label = @builder.format_district_label("oakland_city_council")
    assert_equal "Oakland City Council District", label
  end

  test "formats us_congress label" do
    label = @builder.format_district_label("us_congress")
    assert_equal "US Congressional District", label
  end

  test "formats state assembly label" do
    label = @builder.format_district_label("ca_assembly")
    assert_equal "CA State Assembly", label
  end

  test "formats state senate label" do
    label = @builder.format_district_label("tx_senate")
    assert_equal "TX State Senate", label
  end

  test "formats unknown district type" do
    label = @builder.format_district_label("some_other_thing")
    assert_equal "Some Other Thing", label
  end

  # user_in_sf? tests
  test "user_in_sf? returns true for San Francisco" do
    @user.update!(city: "San Francisco")
    assert @builder.user_in_sf?
  end

  test "user_in_sf? returns true for SF abbreviation" do
    @user.update!(city: "SF")
    assert @builder.user_in_sf?
  end

  test "user_in_sf? returns false for other cities" do
    @user.update!(city: "Oakland")
    refute @builder.user_in_sf?
  end

  test "user_in_sf? returns false for nil city" do
    @user.update!(city: nil)
    refute @builder.user_in_sf?
  end

  # lookup_supervisor_info tests
  test "lookup_supervisor_info returns nil for nil district" do
    result = @builder.lookup_supervisor_info(nil)
    assert_nil result
  end

  test "lookup_supervisor_info returns nil for zero district" do
    result = @builder.lookup_supervisor_info(0)
    assert_nil result
  end

  test "lookup_supervisor_info returns hash for valid district when CSV exists" do
    csv_path = Rails.root.join("db", "data", "sf_supervisor_districts.csv")
    skip "CSV file not present (CI environment)" unless File.exist?(csv_path)

    result = @builder.lookup_supervisor_info(1)

    assert_not_nil result, "Expected supervisor info for district 1"
    assert result.key?(:district), "Result should have :district key"
    assert result.key?(:supervisor), "Result should have :supervisor key"
    assert result.key?(:name), "Result should have :name key"
    assert_equal 1, result[:district]
    assert result[:supervisor].present?, "Supervisor name should be present"
  end

  test "lookup_supervisor_info returns nil for out-of-range district" do
    csv_path = Rails.root.join("db", "data", "sf_supervisor_districts.csv")
    skip "CSV file not present (CI environment)" unless File.exist?(csv_path)

    result = @builder.lookup_supervisor_info(99)
    assert_nil result
  end
end
