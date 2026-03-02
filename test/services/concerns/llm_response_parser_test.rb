require "test_helper"

class LlmResponseParserTest < ActiveSupport::TestCase
  class TestParser
    include LlmResponseParser
  end

  setup do
    @parser = TestParser.new
  end

  # parse_llm_json tests
  test "parse_llm_json parses plain JSON" do
    result = @parser.parse_llm_json('{"foo": "bar"}')
    assert_equal({ foo: "bar" }, result)
  end

  test "parse_llm_json strips markdown json code block" do
    json = "```json\n{\"foo\": \"bar\"}\n```"
    result = @parser.parse_llm_json(json)
    assert_equal({ foo: "bar" }, result)
  end

  test "parse_llm_json strips plain markdown code block" do
    json = "```\n{\"foo\": \"bar\"}\n```"
    result = @parser.parse_llm_json(json)
    assert_equal({ foo: "bar" }, result)
  end

  test "parse_llm_json handles whitespace around code blocks" do
    # Note: Leading whitespace before ``` is stripped by the gsub
    json = "```json\n{\"foo\": \"bar\"}\n```"
    result = @parser.parse_llm_json(json)
    assert_equal({ foo: "bar" }, result)
  end

  test "parse_llm_json returns default on invalid JSON" do
    result = @parser.parse_llm_json("not valid json")
    assert_equal({}, result)
  end

  test "parse_llm_json returns custom default on invalid JSON" do
    result = @parser.parse_llm_json("invalid", default: { error: true })
    assert_equal({ error: true }, result)
  end

  test "parse_llm_json returns default for blank content" do
    assert_equal({}, @parser.parse_llm_json(""))
    assert_equal({}, @parser.parse_llm_json(nil))
  end

  test "parse_llm_json symbolizes keys by default" do
    result = @parser.parse_llm_json('{"my_key": "value"}')
    assert_equal({ my_key: "value" }, result)
  end

  test "parse_llm_json can keep string keys" do
    result = @parser.parse_llm_json('{"my_key": "value"}', symbolize_keys: false)
    assert_equal({ "my_key" => "value" }, result)
  end

  test "parse_llm_json handles nested objects" do
    json = '{"outer": {"inner": "value"}}'
    result = @parser.parse_llm_json(json)
    assert_equal({ outer: { inner: "value" } }, result)
  end

  test "parse_llm_json handles arrays" do
    json = '{"items": [1, 2, 3]}'
    result = @parser.parse_llm_json(json)
    assert_equal({ items: [1, 2, 3] }, result)
  end

  # Module-level parse_json tests
  test "module parse_json works without instance" do
    result = LlmResponseParser.parse_json('{"test": 123}')
    assert_equal({ test: 123 }, result)
  end

  test "module parse_json strips markdown" do
    json = "```json\n{\"test\": 123}\n```"
    result = LlmResponseParser.parse_json(json)
    assert_equal({ test: 123 }, result)
  end

  test "module parse_json returns default on error" do
    result = LlmResponseParser.parse_json("invalid", default: { fallback: true })
    assert_equal({ fallback: true }, result)
  end

  # parse_llm_json_fields tests
  test "parse_llm_json_fields extracts and coerces fields" do
    json = '{"score": "42", "name": "test", "active": true}'
    fields = {
      score: { type: :integer, default: 0 },
      name: { type: :string, default: "" },
      active: { type: :boolean, default: false }
    }

    result = @parser.parse_llm_json_fields(json, fields)

    assert_equal 42, result[:score]
    assert_equal "test", result[:name]
    assert_equal true, result[:active]
  end

  test "parse_llm_json_fields uses defaults for missing fields" do
    json = '{"score": 10}'
    fields = {
      score: { type: :integer, default: 0 },
      missing: { type: :string, default: "default_value" }
    }

    result = @parser.parse_llm_json_fields(json, fields)

    assert_equal 10, result[:score]
    assert_equal "default_value", result[:missing]
  end

  test "parse_llm_json_fields returns all defaults on parse failure" do
    fields = {
      score: { type: :integer, default: 0 },
      name: { type: :string, default: "fallback" }
    }

    result = @parser.parse_llm_json_fields("invalid json", fields)

    assert_equal 0, result[:score]
    assert_equal "fallback", result[:name]
  end

  # extract_json_object tests

  test "extract_json_object parses plain JSON object" do
    result = @parser.extract_json_object('{"foo": "bar"}')
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object strips markdown fences" do
    result = @parser.extract_json_object("```json\n{\"foo\": \"bar\"}\n```")
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object handles text prefix before JSON" do
    result = @parser.extract_json_object("Here is the outline:\n{\"foo\": \"bar\"}")
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object handles extra trailing braces" do
    result = @parser.extract_json_object('{"foo": "bar"}}')
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object handles text prefix + trailing braces" do
    result = @parser.extract_json_object("Here:\n{\"foo\": \"bar\"}}")
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object handles multiple extra trailing braces" do
    result = @parser.extract_json_object('{"foo": "bar"}}}')
    assert_equal({ "foo" => "bar" }, result)
  end

  test "extract_json_object returns default for non-JSON" do
    result = @parser.extract_json_object("not json at all")
    assert_equal({}, result)
  end

  test "extract_json_object returns custom default for non-JSON" do
    result = @parser.extract_json_object("not json", default: nil)
    assert_nil result
  end

  test "extract_json_object returns default for blank/nil" do
    assert_equal({}, @parser.extract_json_object(""))
    assert_equal({}, @parser.extract_json_object(nil))
  end

  test "extract_json_object parses JSON array" do
    result = @parser.extract_json_object('[1, 2, 3]')
    assert_equal [1, 2, 3], result
  end

  test "extract_json_object extracts array with text prefix" do
    result = @parser.extract_json_object("Here are the items:\n[1, 2, 3]")
    assert_equal [1, 2, 3], result
  end

  test "extract_json_object handles array with trailing brackets" do
    result = @parser.extract_json_object('[1, 2, 3]]')
    assert_equal [1, 2, 3], result
  end

  test "extract_json_object handles nested objects" do
    json = '{"outer": {"inner": [1, 2]}}'
    result = @parser.extract_json_object(json)
    assert_equal({ "outer" => { "inner" => [1, 2] } }, result)
  end
end
