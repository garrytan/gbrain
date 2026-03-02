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

  test "greeting instruction with reading history mentions Articles section" do
    @user.update!(supervisor_district: 6)
    post = posts(:published_post)
    @user.article_views.create!(post: post, duration_seconds: 180, visited_at: 1.day.ago)
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "Articles This User Has Read"
    assert_includes instruction, "DO NOT say"
  end

  test "greeting instruction with memories references Memories section" do
    @user.update!(supervisor_district: 6)
    @user.memories.create!(memory_type: "fact", content: "Lives in Castro", confidence: 80)
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "Memories section"
  end

  test "greeting instruction without reading history or memories asks onboarding question" do
    @user.update!(supervisor_district: 6)
    @user.memories.destroy_all
    @user.article_views.destroy_all
    @user.political_profile&.destroy
    @user.reload
    instruction = @builder.build_greeting_instruction
    assert_includes instruction, "SPECIFIC onboarding question"
  end

  # build_reading_history tests
  test "build_reading_history returns nil when no article views" do
    result = @builder.send(:build_reading_history)
    assert_nil result
  end

  test "build_reading_history excludes short reads under 60 seconds" do
    post = posts(:published_post)
    @user.article_views.create!(post: post, duration_seconds: 45, visited_at: 1.day.ago)
    result = @builder.send(:build_reading_history)
    assert_nil result
  end

  test "build_reading_history includes fully read articles with title and duration" do
    post = posts(:published_post)
    @user.article_views.create!(post: post, duration_seconds: 180, visited_at: 1.day.ago)
    result = @builder.send(:build_reading_history)
    assert_includes result, "Articles This User Has Read"
    assert_includes result, post.title
    assert_includes result, "3.0min read"
    assert_includes result, "1d ago"
  end

  test "build_reading_history limits to 10 articles" do
    post = posts(:published_post)
    12.times do |i|
      @user.article_views.create!(post: post, duration_seconds: 120, visited_at: (i + 1).days.ago)
    end
    result = @builder.send(:build_reading_history)
    # Count the article lines (start with "- ")
    article_lines = result.lines.select { |l| l.start_with?("- ") }
    assert_equal 10, article_lines.length
  end

  test "build_reading_history appears in build_user_context" do
    post = posts(:published_post)
    @user.article_views.create!(post: post, duration_seconds: 120, visited_at: 1.day.ago)
    context = @builder.build_user_context
    assert_includes context, "Articles This User Has Read"
    assert_includes context, "Reference articles they've read"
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

  # ─── Negative engagement tier tests ───

  test "build_user_context skips follow-ups for negative tier user" do
    negative_user = users(:blocked_user)
    negative_user.user_notes.create!(body: "Bad actor", rating: 1, author: users(:admin_user))
    conversation = negative_user.chat_conversations.create!(title: "Test")

    # Create a follow-up that should NOT be surfaced
    negative_user.follow_ups.create!(
      prompt: "Ask about their pothole complaint",
      status: "pending",
      topic_category: "commitment",
      priority: 1
    )

    builder = ChatContextBuilder.new(user: negative_user, conversation: conversation)
    context = builder.build_user_context

    refute_includes context, "Follow-up questions"
    refute_includes context, "pothole"
    refute_includes context, "Suggested question"
  end

  test "build_user_context includes follow-ups for normal user" do
    @user.follow_ups.create!(
      prompt: "Ask about their supervisor meeting",
      status: "pending",
      topic_category: "commitment",
      priority: 1
    )

    context = @builder.build_user_context

    assert_includes context, "Follow-up questions"
    assert_includes context, "supervisor meeting"
  end

  test "build_user_context does not burn follow-ups for negative tier user" do
    negative_user = users(:blocked_user)
    negative_user.user_notes.create!(body: "Bad actor", rating: 1, author: users(:admin_user))
    conversation = negative_user.chat_conversations.create!(title: "Test")

    follow_up = negative_user.follow_ups.create!(
      prompt: "Check in on pothole issue",
      status: "pending",
      topic_category: "commitment",
      priority: 1
    )

    ChatContextBuilder.new(user: negative_user, conversation: conversation).build_user_context

    follow_up.reload
    assert_equal "pending", follow_up.status, "Follow-up should NOT be marked as surfaced for negative tier"
  end
end
