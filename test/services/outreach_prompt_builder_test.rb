require "test_helper"

class OutreachPromptBuilderTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current
    )

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      affinity_reasoning: "Strong tech background, housing advocate",
      admin_summary: "Tech founder, pro-housing, active in local politics.",
      profile_snapshot: {
        "linkedin" => { "headline" => "CEO at BuildHousing.io", "company" => "BuildHousing", "title" => "CEO" },
        "x" => { "bio" => "Building more homes in the Bay Area. YIMBY.", "username" => "janebuilds", "followers_count" => 2400 }
      }
    )
  end

  test "raises on invalid step" do
    assert_raises(ArgumentError) do
      OutreachPromptBuilder.new(user: @user, step: "invalid_step")
    end
  end

  test "step_1 prompt includes social profile data and asks about civic issues" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:system].include?("First Outreach")
    assert result[:system].include?("100-150 words")
    assert result[:user_message].include?("CEO at BuildHousing.io")
    assert result[:user_message].include?("janebuilds")
    assert result[:user_message].include?("YIMBY")
    assert_equal "write_outreach_email", result[:tool][:name]
    assert_includes result[:tool][:input_schema][:properties].keys, :subject
    assert_includes result[:tool][:input_schema][:required], "subject"
  end

  test "step_2 prompt includes conversation thread and example answers" do
    thread = [
      { type: :outbound, at: 1.day.ago, body: "Hey, what civic issues matter to you?", step: "step_1" },
      { type: :inbound, at: 12.hours.ago, body: "I care about housing and transit. Permitting is broken." }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "step_2", conversation_thread: thread).build

    assert result[:system].include?("Follow-up")
    assert result[:system].include?("100-200 words")
    # Should include Garry's example answers
    assert result[:system].include?("Garry's Example Answers")
    assert result[:system].include?("Fremont")
    # Should include conversation thread
    assert result[:user_message].include?("housing and transit")
    assert result[:user_message].include?("Permitting is broken")
  end

  test "step_2b prompt is brief and references terse answer" do
    thread = [
      { type: :outbound, at: 2.days.ago, body: "What issues do you care about?", step: "step_1" },
      { type: :inbound, at: 1.day.ago, body: "Housing." },
      { type: :outbound, at: 1.day.ago, body: "Can you tell me more about your background?", step: "step_2" },
      { type: :inbound, at: 12.hours.ago, body: "I work in tech." }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "step_2b", conversation_thread: thread).build

    assert result[:system].include?("Gentle Nudge")
    assert result[:system].include?("50-100 words")
    assert result[:user_message].include?("I work in tech.")
  end

  test "accept prompt includes welcome content and what they get" do
    result = OutreachPromptBuilder.new(user: @user, step: "accept").build

    assert result[:system].include?("Accept Email")
    assert result[:system].include?("150-300 words")
    assert result[:system].include?("garryslist.org/chat")
    assert result[:system].include?("garryslist.org/account")
  end

  test "reject prompt is brief with no explanation" do
    result = OutreachPromptBuilder.new(user: @user, step: "reject").build

    assert result[:system].include?("Rejection Email")
    assert result[:system].include?("Under 50 words")
    assert result[:system].include?("Do NOT explain why")
    # Reject tool doesn't require subject
    assert_not_includes result[:tool][:input_schema][:properties].keys, :subject
  end

  test "ping prompt is ultra brief" do
    result = OutreachPromptBuilder.new(user: @user, step: "ping").build

    assert result[:system].include?("Check-in Ping")
    assert result[:system].include?("Under 30 words")
  end

  test "reply prompt handles applicant-initiated emails" do
    thread = [
      { type: :inbound, at: 1.hour.ago, body: "Hi, I just signed up. When will I hear back?" }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "reply", conversation_thread: thread).build

    assert result[:system].include?("Reply to Applicant-Initiated Email")
    assert result[:system].include?("50-150 words")
    assert result[:user_message].include?("When will I hear back?")
  end

  test "includes screening data in user message" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:user_message].include?("Affinity Score: 72")
    assert result[:user_message].include?("Tech founder, pro-housing")
  end

  test "includes extracted profile data when present" do
    @user.membership.update!(extracted_profile_data: {
      "occupation" => "Software engineer",
      "civic_interests" => "Housing, transit, education"
    })

    result = OutreachPromptBuilder.new(user: @user, step: "step_2").build

    assert result[:user_message].include?("Software engineer")
    assert result[:user_message].include?("Housing, transit, education")
  end

  test "includes user memories when present" do
    @user.memories.create!(content: "Works at Google on housing tech", confidence: 90, memory_type: "fact")
    @user.memories.create!(content: "Lives in Oakland, commutes to SF", confidence: 80, memory_type: "fact")

    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:user_message].include?("Works at Google on housing tech")
    assert result[:user_message].include?("Lives in Oakland")
  end

  test "includes voice DNA and email voice rules" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    # Voice DNA from GarryVoiceConcern
    assert result[:system].include?("How Garry Actually Sounds")
    # Email voice section
    assert result[:system].include?("Sound like a real person typing quickly in Gmail")
  end

  test "includes corrections section when provided" do
    result = OutreachPromptBuilder.new(
      user: @user,
      step: "step_1",
      corrections: "- Changed greeting\n+ Hey Jane,"
    ).build

    assert result[:system].include?("Admin Corrections")
    assert result[:system].include?("Changed greeting")
  end

  test "works with no screening data" do
    @user.applicant_screening.destroy
    @user.reload

    result = OutreachPromptBuilder.new(user: @user, step: "step_1", screening: nil).build

    assert result[:user_message].include?("Regular User")
    assert_not result[:user_message].include?("Affinity Score")
  end

  test "step_2 always includes example answers section" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_2").build
    # EXAMPLE_ANSWERS is non-empty, so the section should be present
    assert result[:system].include?("Garry's Example Answers")
    assert result[:system].present?
  end
end
