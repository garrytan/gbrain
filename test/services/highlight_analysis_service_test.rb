require "test_helper"

class HighlightAnalysisServiceTest < ActiveSupport::TestCase
  setup do
    @service = HighlightAnalysisService.new
    @words = [
      { text: "Housing", bbox: { x: 0.1, y: 0.1, w: 0.15, h: 0.05 }, chars: [] },
      { text: "crisis", bbox: { x: 0.3, y: 0.1, w: 0.1, h: 0.05 }, chars: [] },
      { text: "50000", bbox: { x: 0.1, y: 0.2, w: 0.1, h: 0.05 }, chars: [] },
      { text: "new", bbox: { x: 0.25, y: 0.2, w: 0.05, h: 0.05 }, chars: [] },
      { text: "homes", bbox: { x: 0.35, y: 0.2, w: 0.1, h: 0.05 }, chars: [] }
    ]
  end

  test "returns highlight options from Claude" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: nil,
      tool_use: [{
        name: "propose_highlights",
        input: {
          options: [
            { name: "Key Statistics", description: "Important numbers", word_indices: [2, 3, 4] },
            { name: "Main Theme", description: "Core message", word_indices: [0, 1] }
          ]
        }
      }]
    })

    result = @service.analyze(
      image_data: "base64data",
      media_type: "image/png",
      intent: "highlight key statistics",
      words: @words
    )

    assert_equal 2, result[:options].size
    assert_equal "Key Statistics", result[:options][0][:name]
    assert_equal [2, 3, 4], result[:options][0][:word_indices]
    assert_equal "Main Theme", result[:options][1][:name]
  end

  test "passes instructions and post_context to Claude" do
    adapter_args = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      adapter_args = kwargs
      true
    end.returns({
      content: nil,
      tool_use: [{
        name: "propose_highlights",
        input: { options: [{ name: "Test", description: "Test", word_indices: [0] }] }
      }]
    })

    @service.analyze(
      image_data: "base64data",
      media_type: "image/png",
      intent: "highlight claims",
      words: @words,
      instructions: "focus on numbers",
      post_context: "This is about housing"
    )

    # Verify the user message contains our instructions and context
    user_message = adapter_args[:messages].first
    text_content = user_message[:content].find { |c| c[:type] == "text" }[:text]
    assert_match(/focus on numbers/, text_content)
    assert_match(/This is about housing/, text_content)
  end

  test "raises AnalysisError when no tool_use returned" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Some text response",
      tool_use: nil
    })

    assert_raises(HighlightAnalysisService::AnalysisError) do
      @service.analyze(
        image_data: "base64data",
        media_type: "image/png",
        intent: "highlight something",
        words: @words
      )
    end
  end

  test "uses forced tool_choice for propose_highlights" do
    adapter_args = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      adapter_args = kwargs
      true
    end.returns({
      content: nil,
      tool_use: [{
        name: "propose_highlights",
        input: { options: [{ name: "Test", description: "d", word_indices: [0] }] }
      }]
    })

    @service.analyze(
      image_data: "base64",
      media_type: "image/png",
      intent: "test",
      words: @words
    )

    assert_equal({ type: "tool", name: "propose_highlights" }, adapter_args[:tool_choice])
  end

  test "formats word list as compact indexed string" do
    adapter_args = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      adapter_args = kwargs
      true
    end.returns({
      content: nil,
      tool_use: [{
        name: "propose_highlights",
        input: { options: [{ name: "Test", description: "d", word_indices: [0] }] }
      }]
    })

    @service.analyze(
      image_data: "base64",
      media_type: "image/png",
      intent: "test",
      words: @words
    )

    user_message = adapter_args[:messages].first
    text_content = user_message[:content].find { |c| c[:type] == "text" }[:text]
    assert_match(/\[0\] Housing/, text_content)
    assert_match(/\[4\] homes/, text_content)
  end
end
