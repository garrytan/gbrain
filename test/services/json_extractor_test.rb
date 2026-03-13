# frozen_string_literal: true

require "test_helper"

class JsonExtractorTest < ActiveSupport::TestCase
  # Test harness — include the concern in a throwaway class
  class Extractor
    include JsonExtractor
    public :extract_json
  end

  setup do
    @extractor = Extractor.new
  end

  test "extracts JSON from markdown code fence" do
    content = <<~TEXT
      Here is the result:
      ```json
      {"title": "Test", "num_clips": 3}
      ```
      That's all.
    TEXT
    result = @extractor.extract_json(content)
    assert_equal "Test", result["title"]
    assert_equal 3, result["num_clips"]
  end

  test "extracts JSON from code fence without json label" do
    content = "```\n{\"key\": \"value\"}\n```"
    result = @extractor.extract_json(content)
    assert_equal "value", result["key"]
  end

  test "extracts raw JSON with surrounding text" do
    content = 'Here is the JSON: {"title": "Hello", "count": 5} and more text after.'
    result = @extractor.extract_json(content)
    assert_equal "Hello", result["title"]
    assert_equal 5, result["count"]
  end

  test "extracts first JSON object when multiple present" do
    content = '{"first": true} {"second": true}'
    result = @extractor.extract_json(content)
    assert_equal true, result["first"]
    assert_nil result["second"]
  end

  test "handles nested braces correctly" do
    content = '{"outer": {"inner": {"deep": 1}}, "sibling": 2}'
    result = @extractor.extract_json(content)
    assert_equal 1, result.dig("outer", "inner", "deep")
    assert_equal 2, result["sibling"]
  end

  test "handles braces inside string values" do
    content = '{"text": "this has {braces} inside", "count": 1}'
    result = @extractor.extract_json(content)
    assert_equal "this has {braces} inside", result["text"]
    assert_equal 1, result["count"]
  end

  test "handles escaped quotes inside strings" do
    content = '{"text": "he said \\"hello\\"", "ok": true}'
    result = @extractor.extract_json(content)
    assert_equal true, result["ok"]
  end

  test "returns nil for nil input" do
    assert_nil @extractor.extract_json(nil)
  end

  test "returns nil for empty string" do
    assert_nil @extractor.extract_json("")
  end

  test "returns nil for content without JSON" do
    assert_nil @extractor.extract_json("Just some plain text without any JSON")
  end

  test "returns nil for malformed JSON" do
    assert_nil @extractor.extract_json("{broken: json, no quotes}")
  end

  test "returns nil for JSON array (not hash)" do
    assert_nil @extractor.extract_json('[1, 2, 3]')
  end

  test "returns nil for unmatched opening brace" do
    assert_nil @extractor.extract_json('{"key": "value"')
  end

  test "prefers code fence over raw JSON" do
    content = <<~TEXT
      {"raw": true}
      ```json
      {"fenced": true}
      ```
    TEXT
    result = @extractor.extract_json(content)
    assert_equal true, result["fenced"]
  end
end
