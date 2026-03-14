# frozen_string_literal: true

require "test_helper"

class ContextClassifierServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
  end

  test "classify returns article_type, confidence, and notes" do
    stub_classify_response("policy_argument", "high", "Evidence-driven with specific CTA")

    result = ContextClassifierService.classify(@post)

    assert_equal "policy_argument", result[:article_type]
    assert_equal "high", result[:confidence]
    assert_equal "Evidence-driven with specific CTA", result[:notes]
  end

  test "classify returns nil for post with blank content" do
    post = Post.new(title: nil, structured_content: {})

    result = ContextClassifierService.classify(post)

    assert_nil result
  end

  test "classify returns nil on API error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API error")

    result = ContextClassifierService.classify(@post)

    assert_nil result
  end

  test "classify returns nil when tool_use is empty" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: nil,
      metadata: { input_tokens: 100, output_tokens: 50 }
    })

    result = ContextClassifierService.classify(@post)

    assert_nil result
  end

  test "classify handles all 8 article types" do
    PostGenerationCore::ARTICLE_TYPES.each do |type|
      stub_classify_response(type, "high", "Test note")

      result = ContextClassifierService.classify(@post)

      assert_equal type, result[:article_type], "Expected #{type} but got #{result[:article_type]}"
    end
  end

  private

  def stub_classify_response(article_type, confidence, notes)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "toolu_test",
        name: "classify_article",
        input: {
          "article_type" => article_type,
          "confidence" => confidence,
          "notes" => notes
        }
      }],
      metadata: { input_tokens: 500, output_tokens: 100 }
    })
  end
end
