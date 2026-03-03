require "test_helper"

class LlmTextPatcherTest < ActiveSupport::TestCase
  setup do
    @body = <<~BODY
      San Francisco's Board of Supervisors voted 8-3 to approve the new housing policy on January 15, 2026.

      The policy is expected to create 50,000 new housing units over the next decade. Mayor Breed called it "the most significant housing legislation in a generation."

      The median home price in San Francisco is currently $1.4 million, according to local reports.
    BODY
  end

  # ─────────────────────────────────────────────────────────
  # extract_paragraph
  # ─────────────────────────────────────────────────────────

  test "extract_paragraph finds paragraph by context_sentence" do
    item = { "context_sentence" => "Mayor Breed called it" }

    paragraph, start_idx, end_idx = LlmTextPatcher.extract_paragraph(@body, item)

    assert_includes paragraph, "50,000 new housing units"
    assert_includes paragraph, "Mayor Breed called it"
    assert start_idx < end_idx
  end

  test "extract_paragraph falls back to offset when context_sentence not found" do
    # Use offset pointing to the second paragraph
    offset = @body.index("The policy is expected")
    item = { "context_sentence" => "This text is not in the body", "position" => { "offset" => offset } }

    paragraph, start_idx, end_idx = LlmTextPatcher.extract_paragraph(@body, item)

    assert_includes paragraph, "50,000 new housing units"
    assert start_idx < end_idx
  end

  test "extract_paragraph returns nil when nothing found" do
    item = { "context_sentence" => "Completely unrelated text not in body" }

    result = LlmTextPatcher.extract_paragraph(@body, item)

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # apply_llm_patch — success
  # ─────────────────────────────────────────────────────────

  test "apply_llm_patch succeeds with advisory item" do
    item = {
      "id" => "item_1",
      "type" => "advisory",
      "commentary" => "Add a source citation for the housing units claim.",
      "context_sentence" => "The policy is expected to create 50,000 new housing units over the next decade.",
      "source_url" => "https://sfchronicle.com/housing",
      "source_title" => "SF Chronicle"
    }

    edited_paragraph = 'The policy is expected to create 50,000 new housing units over the next decade, [according to the SF Chronicle](https://sfchronicle.com/housing). Mayor Breed called it "the most significant housing legislation in a generation."'

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: edited_paragraph })

    result = LlmTextPatcher.apply_llm_patch(@body, item)

    assert result[:applied], "Should apply the patch"
    assert_nil result[:error]
    assert_includes result[:patched_body], "according to the SF Chronicle"
    # Original body structure preserved
    assert_includes result[:patched_body], "San Francisco's Board of Supervisors"
    assert_includes result[:patched_body], "$1.4 million"
  end

  test "apply_llm_patch succeeds with failed deterministic item" do
    item = {
      "id" => "item_2",
      "type" => "actionable",
      "current_text" => "$1.4 million",
      "proposed_text" => "$1.5 million",
      "commentary" => "The median price has been updated to $1.5M as of Q4 2025.",
      "context_sentence" => "The median home price in San Francisco is currently $1.4 million"
    }

    edited_paragraph = "The median home price in San Francisco is currently $1.5 million, according to local reports."

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: edited_paragraph })

    result = LlmTextPatcher.apply_llm_patch(@body, item)

    assert result[:applied]
    assert_includes result[:patched_body], "$1.5 million"
  end

  # ─────────────────────────────────────────────────────────
  # apply_llm_patch — failure
  # ─────────────────────────────────────────────────────────

  test "apply_llm_patch fails when LLM returns unchanged paragraph" do
    item = {
      "id" => "item_3",
      "type" => "advisory",
      "commentary" => "Consider adding a citation.",
      "context_sentence" => "Mayor Breed called it"
    }

    # LLM returns the original paragraph unchanged
    original_paragraph = 'The policy is expected to create 50,000 new housing units over the next decade. Mayor Breed called it "the most significant housing legislation in a generation."'
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: original_paragraph })

    result = LlmTextPatcher.apply_llm_patch(@body, item)

    refute result[:applied]
    assert_equal "LLM returned paragraph unchanged", result[:error]
    assert_equal @body, result[:patched_body]
  end

  test "apply_llm_patch fails when Sonnet raises" do
    item = {
      "id" => "item_4",
      "type" => "advisory",
      "commentary" => "Add citation.",
      "context_sentence" => "Mayor Breed called it"
    }

    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    result = LlmTextPatcher.apply_llm_patch(@body, item)

    refute result[:applied]
    assert_equal "LLM edit could not be applied", result[:error]
    assert_equal @body, result[:patched_body]
  end

  test "apply_llm_patch fails when paragraph not found" do
    item = {
      "id" => "item_5",
      "type" => "advisory",
      "commentary" => "Fix this.",
      "context_sentence" => "This sentence is not in the body at all"
    }

    result = LlmTextPatcher.apply_llm_patch(@body, item)

    refute result[:applied]
    assert_equal "Could not locate paragraph in body", result[:error]
  end

  # ─────────────────────────────────────────────────────────
  # build_instruction
  # ─────────────────────────────────────────────────────────

  test "build_instruction includes replacement, commentary, and source" do
    item = {
      "current_text" => "$1.4 million",
      "proposed_text" => "$1.5 million",
      "commentary" => "Updated price.",
      "source_url" => "https://example.com",
      "source_title" => "Example"
    }

    instruction = LlmTextPatcher.send(:build_instruction, item)

    assert_includes instruction, 'Replace "$1.4 million" with "$1.5 million"'
    assert_includes instruction, "Updated price."
    assert_includes instruction, "[Example](https://example.com)"
  end

  test "build_instruction uses context_sentence when no current_text" do
    item = {
      "commentary" => "Add a citation for this claim.",
      "context_sentence" => "The Board voted 8-3"
    }

    instruction = LlmTextPatcher.send(:build_instruction, item)

    assert_includes instruction, "Add a citation"
    assert_includes instruction, 'The sentence to modify: "The Board voted 8-3"'
  end
end
