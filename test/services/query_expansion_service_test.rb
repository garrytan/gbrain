require "test_helper"

class QueryExpansionServiceTest < ActiveSupport::TestCase
  test "returns original query plus alternatives when LLM returns tool_use" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "expand_query",
        input: {
          "alternative_queries" => [
            "San Francisco housing crisis",
            "Bay Area affordable housing policy"
          ]
        }
      }]
    })

    result = QueryExpansionService.expand("SF housing policy reform")

    assert_equal 3, result.length
    assert_equal "SF housing policy reform", result.first
    assert_includes result, "San Francisco housing crisis"
    assert_includes result, "Bay Area affordable housing policy"
  end

  test "returns just original for very short queries" do
    # Should not even call LLM for 1-2 word queries
    AnthropicAdapter.any_instance.expects(:chat).never

    result = QueryExpansionService.expand("housing")
    assert_equal ["housing"], result

    result = QueryExpansionService.expand("SF")
    assert_equal ["SF"], result
  end

  test "returns just original for blank query" do
    result = QueryExpansionService.expand("")
    assert_equal [""], result

    result = QueryExpansionService.expand(nil)
    assert_equal [nil], result
  end

  test "returns just original on LLM failure" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API error"))

    result = QueryExpansionService.expand("housing policy reform")
    assert_equal ["housing policy reform"], result
  end

  test "returns just original when tool_use is nil" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Some text response",
      tool_use: nil
    })

    result = QueryExpansionService.expand("housing policy reform")
    assert_equal ["housing policy reform"], result
  end

  test "caps at MAX_QUERIES total" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "expand_query",
        input: {
          "alternative_queries" => [
            "query A",
            "query B",
            "query C",
            "query D"
          ]
        }
      }]
    })

    result = QueryExpansionService.expand("original query here")
    assert result.length <= QueryExpansionService::MAX_QUERIES
    assert_equal "original query here", result.first
  end

  test "deduplicates identical queries" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "expand_query",
        input: {
          "alternative_queries" => [
            "housing policy reform",  # Same as original
            "SF housing crisis"
          ]
        }
      }]
    })

    result = QueryExpansionService.expand("housing policy reform")
    assert_equal result, result.uniq
  end
end
