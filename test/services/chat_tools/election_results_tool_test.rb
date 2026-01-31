require "test_helper"

class ChatTools::ElectionResultsToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::ElectionResultsTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "lookup_election_results", ChatTools::ElectionResultsTool.name
  end

  test "has description mentioning historical results" do
    description = ChatTools::ElectionResultsTool.description
    assert description.present?
    assert_includes description.downcase, "historical"
  end

  test "input schema has candidate_name parameter" do
    schema = ChatTools::ElectionResultsTool.input_schema
    assert schema[:properties].key?(:candidate_name)
  end

  test "input schema has race parameter" do
    schema = ChatTools::ElectionResultsTool.input_schema
    assert schema[:properties].key?(:race)
  end

  test "input schema has year parameter" do
    schema = ChatTools::ElectionResultsTool.input_schema
    assert schema[:properties].key?(:year)
  end

  test "requires candidate_name or race" do
    result = @tool.call({})
    assert_includes result, "provide either a candidate name or race"
  end

  test "returns no candidates message when not found" do
    result = @tool.call({ "candidate_name" => "Nonexistent Person" })
    assert_includes result, "No candidates found"
  end

  test "returns no races message when not found" do
    result = @tool.call({ "race" => "Nonexistent Race" })
    assert_includes result, "No races found"
  end

  test "handles symbol keys" do
    result = @tool.call({ candidate_name: "Nonexistent" })
    assert_includes result, "No candidates found"
  end

  test "handles string keys" do
    result = @tool.call({ "candidate_name" => "Nonexistent" })
    assert_includes result, "No candidates found"
  end

  test "filters by year when provided" do
    result = @tool.call({ "race" => "Mayor", "year" => 2020 })
    # Should not find anything for 2020
    assert_includes result, "No races found"
  end

  test "number_with_delimiter formats numbers" do
    formatted = @tool.send(:number_with_delimiter, 1234567)
    assert_equal "1,234,567", formatted
  end

  test "number_with_delimiter handles nil" do
    formatted = @tool.send(:number_with_delimiter, nil)
    assert_equal "", formatted
  end

  test "number_with_delimiter handles small numbers" do
    formatted = @tool.send(:number_with_delimiter, 123)
    assert_equal "123", formatted
  end

  test "call method exists and accepts input" do
    assert_respond_to @tool, :call
  end

  # SQL injection sanitization tests
  test "percent character in candidate name does not cause wildcard matching" do
    # If not sanitized, "%" would match all people
    result = @tool.call({ "candidate_name" => "%" })
    # Should not find anyone unless there's literally a % in their name
    assert_includes result, "No candidates found"
  end

  test "percent character in race filter does not cause wildcard matching" do
    result = @tool.call({ "race" => "%" })
    assert_includes result, "No races found"
  end

  test "underscore character in input does not match single characters" do
    # If not sanitized, "_" would match any single character
    result = @tool.call({ "candidate_name" => "___" })
    assert_includes result, "No candidates found"
  end
end
