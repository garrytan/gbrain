# frozen_string_literal: true

require "test_helper"

class LlmEmailWriterTest < ActiveSupport::TestCase
  class TestWriter
    include LlmEmailWriter
  end

  setup do
    @writer = TestWriter.new
  end

  test "detect_banned_phrases uses default BANNED_PHRASES when no banned_list given" do
    violations = @writer.send(:detect_banned_phrases, "here's the kicker about this")
    assert_includes violations, "here's the kicker"
  end

  test "detect_banned_phrases uses provided banned_list when given" do
    custom_list = ["custom phrase", "another phrase"]
    violations = @writer.send(:detect_banned_phrases, "this has a custom phrase in it", banned_list: custom_list)
    assert_equal ["custom phrase"], violations
  end

  test "detect_banned_phrases with banned_list ignores default BANNED_PHRASES" do
    custom_list = ["only this"]
    violations = @writer.send(:detect_banned_phrases, "here's the kicker", banned_list: custom_list)
    assert_empty violations
  end

  test "detect_banned_phrases returns empty for nil text" do
    assert_empty @writer.send(:detect_banned_phrases, nil)
    assert_empty @writer.send(:detect_banned_phrases, nil, banned_list: ["test"])
  end
end
