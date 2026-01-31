require "test_helper"

class ChatTools::CandidateLookupToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::CandidateLookupTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "lookup_candidate", ChatTools::CandidateLookupTool.name
  end

  test "has description" do
    description = ChatTools::CandidateLookupTool.description
    assert description.present?
    assert_includes description.downcase, "candidate"
  end

  test "input schema requires name" do
    schema = ChatTools::CandidateLookupTool.input_schema
    assert_includes schema[:required], "name"
  end

  test "input schema has optional race parameter" do
    schema = ChatTools::CandidateLookupTool.input_schema
    assert schema[:properties].key?(:race)
  end

  test "finds candidate by name" do
    result = @tool.call({ "name" => "Daniel Lurie" })
    assert_includes result, "Daniel Lurie"
    assert_includes result, "Mayor"
  end

  test "finds candidate by partial name" do
    result = @tool.call({ "name" => "Lurie" })
    assert_includes result, "Daniel Lurie"
  end

  test "returns no candidates message when not found" do
    result = @tool.call({ "name" => "Nonexistent Person" })
    assert_includes result, "No candidates found"
  end

  test "filters by race when provided" do
    result = @tool.call({ "name" => "Daniel", "race" => "Mayor" })
    assert_includes result, "Daniel Lurie"
    assert_includes result, "Mayor"
  end

  test "shows endorsement status" do
    result = @tool.call({ "name" => "Daniel Lurie" })
    assert_includes result, "ENDORSED"
  end

  test "shows not endorsed status" do
    result = @tool.call({ "name" => "Mark Farrell" })
    assert_includes result, "Not Endorsed"
  end

  test "includes endorsement reasoning when present" do
    result = @tool.call({ "name" => "Daniel Lurie" })
    assert_includes result, "Why:"
    assert_includes result, "Tipping Point"
  end

  test "includes campaign URL when present" do
    result = @tool.call({ "name" => "Daniel Lurie" })
    assert_includes result, "daniellurie.com"
  end

  test "includes bio summary when present" do
    result = @tool.call({ "name" => "Daniel Lurie" })
    assert_includes result, "Bio:"
  end

  test "case insensitive search" do
    result = @tool.call({ "name" => "daniel lurie" })
    assert_includes result, "Daniel Lurie"
  end

  # Nil/blank name handling
  test "returns helpful message when name is nil" do
    result = @tool.call({ "name" => nil })
    assert_includes result, "Please provide a candidate name"
  end

  test "returns helpful message when name is empty string" do
    result = @tool.call({ "name" => "" })
    assert_includes result, "Please provide a candidate name"
  end

  test "returns helpful message when name key is missing" do
    result = @tool.call({})
    assert_includes result, "Please provide a candidate name"
  end

  # SQL injection sanitization tests
  test "percent character in name does not cause wildcard matching" do
    # If not sanitized, "%" would match all candidates
    result = @tool.call({ "name" => "%" })
    # Should not find anyone unless there's literally a % in their name
    assert_includes result, "No candidates found"
  end

  test "percent character in race filter does not cause wildcard matching" do
    result = @tool.call({ "name" => "Daniel Lurie", "race" => "%" })
    assert_includes result, "No candidates found"
  end

  test "underscore character does not match single characters" do
    # If not sanitized, "_aniel" would match "Daniel"
    result = @tool.call({ "name" => "_aniel" })
    assert_includes result, "No candidates found"
  end
end
