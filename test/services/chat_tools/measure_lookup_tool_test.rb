require "test_helper"

class ChatTools::MeasureLookupToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::MeasureLookupTool.new(user: @user)
  end

  test "has correct tool name" do
    assert_equal "lookup_measure", ChatTools::MeasureLookupTool.name
  end

  test "has description mentioning ballot measure" do
    description = ChatTools::MeasureLookupTool.description
    assert description.present?
    assert_includes description.downcase, "ballot measure"
  end

  test "input schema requires identifier" do
    schema = ChatTools::MeasureLookupTool.input_schema
    assert_includes schema[:required], "identifier"
  end

  test "finds measure by identifier" do
    result = @tool.call({ "identifier" => "Prop A" })
    assert_includes result, "Prop A"
    assert_includes result, "Affordable Housing Bond"
  end

  test "finds measure by title" do
    result = @tool.call({ "identifier" => "Housing Bond" })
    assert_includes result, "Prop A"
  end

  test "returns no measures message when not found" do
    result = @tool.call({ "identifier" => "Prop Z" })
    assert_includes result, "No ballot measures found"
  end

  test "shows YES partner-org positions" do
    measure = ballot_measures(:prop_a_2024)
    measure.update!(endorsements: [
      { "org_id" => 1, "org_name" => "GrowSF", "position" => "yes" }
    ])
    result = @tool.call({ "identifier" => "Prop A" })
    assert_includes result, "Voting YES:"
    assert_includes result, "GrowSF"
  end

  test "shows NO partner-org positions" do
    measure = ballot_measures(:prop_c_2024)
    measure.update!(endorsements: [
      { "org_id" => 1, "org_name" => "Bay Area Council", "position" => "no" }
    ])
    result = @tool.call({ "identifier" => "Prop C" })
    assert_includes result, "Prop C"
    assert_includes result, "Voting NO:"
    assert_includes result, "Bay Area Council"
  end

  test "renders measure cleanly when no partner-org positions" do
    result = @tool.call({ "identifier" => "Prop D" })
    assert_includes result, "Prop D"
    refute_includes result, "Voting YES:"
    refute_includes result, "Voting NO:"
  end

  test "includes summary when present" do
    result = @tool.call({ "identifier" => "Prop A" })
    assert_includes result, "affordable housing"
  end

  test "includes official summary when present" do
    result = @tool.call({ "identifier" => "Prop A" })
    assert_includes result, "Official summary:"
  end

  test "case insensitive search" do
    result = @tool.call({ "identifier" => "prop a" })
    assert_includes result, "Prop A"
  end

  # Nil/blank identifier handling
  test "returns helpful message when identifier is nil" do
    result = @tool.call({ "identifier" => nil })
    assert_includes result, "Please provide a ballot measure identifier"
  end

  test "returns helpful message when identifier is empty string" do
    result = @tool.call({ "identifier" => "" })
    assert_includes result, "Please provide a ballot measure identifier"
  end

  test "returns helpful message when identifier key is missing" do
    result = @tool.call({})
    assert_includes result, "Please provide a ballot measure identifier"
  end

  # SQL injection sanitization tests
  test "percent character in identifier does not cause wildcard matching" do
    # If not sanitized, "%" would match all measures
    result = @tool.call({ "identifier" => "%" })
    # Should not find anything unless there's literally a % in the identifier
    assert_includes result, "No ballot measures found"
  end

  test "underscore character in identifier does not match single characters" do
    # If not sanitized, "_rop A" would match "Prop A"
    result = @tool.call({ "identifier" => "_rop A" })
    assert_includes result, "No ballot measures found"
  end
end
