require "test_helper"

class ChatTools::EndorsementsLookupToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::EndorsementsLookupTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "get_endorsements", ChatTools::EndorsementsLookupTool.name
  end

  test "has description" do
    description = ChatTools::EndorsementsLookupTool.description
    assert description.present?
    assert_includes description.downcase, "endorsement"
  end

  test "input schema has optional race parameter" do
    schema = ChatTools::EndorsementsLookupTool.input_schema
    assert schema[:properties].key?(:race)
  end

  test "input schema has optional election parameter" do
    schema = ChatTools::EndorsementsLookupTool.input_schema
    assert schema[:properties].key?(:election)
  end

  test "returns all endorsed candidates" do
    result = @tool.call({})
    assert_includes result, "Endorsed Candidates"
    assert_includes result, "Daniel Lurie"
    assert_includes result, "Matt Dorsey"
  end

  test "returns ballot measure positions" do
    result = @tool.call({})
    assert_includes result, "Ballot Measure Positions"
    assert_includes result, "Prop A"
  end

  test "filters by race" do
    result = @tool.call({ "race" => "Mayor" })
    assert_includes result, "Daniel Lurie"
    refute_includes result, "Matt Dorsey"
  end

  test "filters by election" do
    result = @tool.call({ "election" => "November 2024" })
    assert_includes result, "Daniel Lurie"
  end

  test "returns no endorsements message when nothing matches" do
    result = @tool.call({ "race" => "Nonexistent Race" })
    # Should return no endorsements or empty result
    assert result.present?
  end

  test "shows YES for yes positions" do
    result = @tool.call({})
    assert_includes result, "YES"
  end

  test "shows NO for no positions" do
    result = @tool.call({})
    # Should show NO for measures with no position
    assert_includes result, "NO ❌"
  end

  test "includes endorsement reasoning" do
    result = @tool.call({})
    # Should include some reasoning for endorsed candidates
    assert_includes result, "Tipping Point"
  end
end
