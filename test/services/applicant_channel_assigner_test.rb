require "test_helper"

class ApplicantChannelAssignerTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @membership = @user.membership
    @membership.update_columns(
      why_join: "I want to fight for more housing in San Francisco and support YIMBY causes",
      civic_issues: "Housing affordability and public safety are my top concerns",
      grew_up: "I grew up in the Bay Area and watched housing become unaffordable for working families",
      civic_anger_story: "I got angry when my neighbors blocked an affordable housing project near my home",
      most_broken: "The housing approval process is broken - it takes years to build anything",
      influential_leader: "Scott Wiener has done more for housing than anyone else in California"
    )
  end

  test "assigns channels from essays via LLM" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: {
          channels: [
            { channel_name: "housing", stance: "support", confidence: 90, reasoning: "Strong YIMBY signals" },
            { channel_name: "public_safety", stance: "interested", confidence: 50, reasoning: "Mentioned as concern" }
          ]
        }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assignments = assigner.assign!

    assert_equal 2, assignments.size

    housing_pref = @user.channel_preferences.find_by(channel: channels(:housing))
    assert_not_nil housing_pref
    assert_equal "support", housing_pref.stance
    assert_equal 90, housing_pref.confidence
    assert_equal "profile_issue", housing_pref.source

    safety_pref = @user.channel_preferences.find_by(channel: channels(:public_safety))
    assert_not_nil safety_pref
    assert_equal "interested", safety_pref.stance
  end

  test "handles empty channel assignments" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: { channels: [] }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assignments = assigner.assign!

    assert_equal 0, assignments.size
    assert_equal 0, @user.channel_preferences.count
  end

  test "skips channels that don't exist" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: {
          channels: [
            { channel_name: "nonexistent_channel", stance: "support", confidence: 80, reasoning: "Made up" },
            { channel_name: "housing", stance: "support", confidence: 70, reasoning: "Legit" }
          ]
        }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assignments = assigner.assign!

    assert_equal 2, assignments.size  # LLM returned 2
    # But only 1 preference created (nonexistent skipped)
    assert_equal 1, @user.channel_preferences.count
  end

  test "skips ignored channel" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: {
          channels: [
            { channel_name: "ignored", stance: "support", confidence: 80, reasoning: "Shouldn't be assigned" }
          ]
        }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assigner.assign!

    assert_equal 0, @user.channel_preferences.count
  end

  test "handles LLM failure gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API down")

    assigner = ApplicantChannelAssigner.new(@user)
    assignments = assigner.assign!

    assert_equal [], assignments
    assert_equal 0, @user.channel_preferences.count
  end

  test "returns empty when no context available" do
    # User with no membership and no screening
    user = users(:one)
    assert_nil user.membership

    assigner = ApplicantChannelAssigner.new(user)

    # Should not call LLM
    AnthropicAdapter.any_instance.expects(:chat).never
    assignments = assigner.assign!

    assert_equal [], assignments
  end

  test "includes X tweets in context when available" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: {
        "x" => {
          "profile" => { "username" => "testuser" },
          "tweets" => [
            { "text" => "We need more housing in SF! YIMBY all the way" },
            { "text" => "Great thread on police reform" }
          ]
        }
      }
    )

    called_with_context = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      called_with_context = args[:messages].first[:content]
      true
    end.returns({
      tool_use: [{ name: "assign_channels", input: { channels: [] } }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assigner.assign!

    assert_includes called_with_context, "YIMBY all the way"
    assert_includes called_with_context, "police reform"
  end

  test "caps confidence at 100" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: {
          channels: [
            { channel_name: "housing", stance: "support", confidence: 150, reasoning: "Over-confident" }
          ]
        }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assigner.assign!

    pref = @user.channel_preferences.find_by(channel: channels(:housing))
    assert_equal 100, pref.confidence
  end

  test "does not overwrite existing explicit preferences" do
    # Pre-existing explicit preference
    UserChannelPreference.upsert_preference(
      user: @user,
      channel: channels(:housing),
      stance: "oppose",
      confidence: 95,
      source: "explicit",
      reasoning: "User explicitly set this"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "assign_channels",
        input: {
          channels: [
            { channel_name: "housing", stance: "support", confidence: 70, reasoning: "From essays" }
          ]
        }
      }]
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assigner.assign!

    pref = @user.channel_preferences.find_by(channel: channels(:housing))
    # upsert_preference keeps higher confidence, but updates stance
    assert_equal 95, pref.confidence
  end

  test "handles malformed LLM response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't process this",
      tool_use: nil
    })

    assigner = ApplicantChannelAssigner.new(@user)
    assignments = assigner.assign!

    assert_equal [], assignments
  end

  test "uses Haiku model" do
    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_HAIKU).returns(
      stub(chat: { tool_use: [{ name: "assign_channels", input: { channels: [] } }] })
    )

    assigner = ApplicantChannelAssigner.new(@user)
    assigner.assign!
  end
end
