# frozen_string_literal: true

require "test_helper"

class ChatTools::CitableResultTest < ActiveSupport::TestCase
  # Test harness: a minimal class that includes CitableResult
  class TestTool
    include ChatTools::CitableResult
    public :build_document_block
  end

  setup do
    @tool = TestTool.new
  end

  test "build_document_block returns valid document hash" do
    block = @tool.build_document_block(
      content: "The grass is green.",
      title: "Nature Facts",
      context_metadata: { source_id: 1, type: "article" }
    )

    assert_equal "document", block[:type]
    assert_equal "text", block[:source][:type]
    assert_equal "text/plain", block[:source][:media_type]
    assert_equal "The grass is green.", block[:source][:data]
    assert_equal "Nature Facts", block[:title]
    assert_equal "source_id:1|type:article", block[:context]
    assert_equal({ enabled: true }, block[:citations])
  end

  test "nil title defaults to Untitled" do
    block = @tool.build_document_block(content: "x", title: nil, context_metadata: {})
    assert_equal "Untitled", block[:title]
  end

  test "empty string title defaults to Untitled" do
    block = @tool.build_document_block(content: "x", title: "", context_metadata: {})
    assert_equal "Untitled", block[:title]
  end

  test "whitespace-only title defaults to Untitled" do
    block = @tool.build_document_block(content: "x", title: "   ", context_metadata: {})
    assert_equal "Untitled", block[:title]
  end

  test "nil content defaults to placeholder" do
    block = @tool.build_document_block(content: nil, title: "T", context_metadata: {})
    assert_equal "(no content)", block[:source][:data]
  end

  test "empty content defaults to placeholder" do
    block = @tool.build_document_block(content: "", title: "T", context_metadata: {})
    assert_equal "(no content)", block[:source][:data]
  end

  test "long title gets truncated to 200 chars" do
    long_title = "A" * 300
    block = @tool.build_document_block(content: "x", title: long_title, context_metadata: {})
    assert block[:title].length <= 200
  end
end
