require "test_helper"

class MemoryExtractionConcernTest < ActiveSupport::TestCase
  class TestHarness
    include MemoryExtractionConcern
    public :parse_memory_json
  end

  setup do
    @harness = TestHarness.new
  end

  test "parses plain JSON array" do
    result = @harness.parse_memory_json('[{"content":"test","category":"personal"}]')
    assert_equal 1, result.size
    assert_equal "test", result.first["content"]
  end

  test "parses JSON array wrapped in ```json fences" do
    input = "```json\n[{\"content\":\"test\"}]\n```"
    result = @harness.parse_memory_json(input)
    assert_equal 1, result.size
    assert_equal "test", result.first["content"]
  end

  test "parses JSON array wrapped in plain ``` fences" do
    input = "```\n[{\"content\":\"test\"}]\n```"
    result = @harness.parse_memory_json(input)
    assert_equal 1, result.size
    assert_equal "test", result.first["content"]
  end

  test "parses JSON array embedded in surrounding text with fences" do
    input = "Here are the results:\n```json\n[{\"content\":\"test\"}]\n```\nDone!"
    result = @harness.parse_memory_json(input)
    assert_equal 1, result.size
    assert_equal "test", result.first["content"]
  end

  test "parses JSON array embedded in surrounding text without fences" do
    input = "Here are the results: [{\"content\":\"test\"}] Hope that helps!"
    result = @harness.parse_memory_json(input)
    assert_equal 1, result.size
  end

  test "returns empty array when no JSON array found" do
    assert_equal [], @harness.parse_memory_json("no json here")
  end

  test "returns empty array for malformed JSON" do
    assert_equal [], @harness.parse_memory_json("[{broken json")
  end

  test "returns empty array for nil input" do
    assert_equal [], @harness.parse_memory_json(nil)
  end

  test "returns empty array for empty string" do
    assert_equal [], @harness.parse_memory_json("")
  end

  test "parses multiple items in array" do
    input = "```json\n[{\"content\":\"a\"},{\"content\":\"b\"}]\n```"
    result = @harness.parse_memory_json(input)
    assert_equal 2, result.size
    assert_equal "a", result.first["content"]
    assert_equal "b", result.last["content"]
  end
end
