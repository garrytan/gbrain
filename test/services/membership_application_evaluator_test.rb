require "test_helper"

class MembershipApplicationEvaluatorTest < ActiveSupport::TestCase
  # ─── Step evaluation tests ─────────────────────────────────

  test "evaluate_step with quality content returns pass and comment from LLM" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "evaluate_step",
        input: { pass: true, question: "", comment: "Housing in the Sunset is a real battleground!" }
      }]
    })

    result = MembershipApplicationEvaluator.evaluate_step(
      "civic_issues",
      "I care deeply about housing affordability and transit in San Francisco",
      "Housing, Transit"
    )

    assert result[:pass]
    assert_equal "Housing in the Sunset is a real battleground!", result[:comment]
  end

  test "evaluate_step with garbage content returns fail with question and no comment" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "evaluate_step",
        input: { pass: false, question: "Could you share more about which civic issues matter to you?", comment: "" }
      }]
    })

    result = MembershipApplicationEvaluator.evaluate_step(
      "civic_issues",
      "asdfasdfasdfasdfasdf",
      "Housing"
    )

    assert_not result[:pass]
    assert result[:question].present?
    assert_equal "", result[:comment]
  end

  test "evaluate_step with short content returns fail without LLM call" do
    # Unstub to verify LLM is NOT called
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    result = MembershipApplicationEvaluator.evaluate_step("civic_issues", "short", "Housing")

    assert_not result[:pass]
  ensure
    # Re-stub for other tests
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Stubbed", tool_use: nil })
  end

  test "evaluate_step essays with short essay returns fail without LLM" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    result = MembershipApplicationEvaluator.evaluate_step(
      "essays",
      { "grew_up" => "Short", "civic_anger_story" => "a" * 140,
        "most_broken" => "a" * 140, "influential_leader" => "a" * 140 }
    )

    assert_not result[:pass]
    assert_match(/complete all four/, result[:question])
  ensure
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Stubbed", tool_use: nil })
  end

  test "evaluate_step essays with malformed JSON returns fail" do
    result = MembershipApplicationEvaluator.evaluate_step("essays", "not json at all")

    assert_not result[:pass]
    assert_match(/complete all four/, result[:question])
  end

  test "evaluate_step LLM error fails open" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM timeout"))

    result = MembershipApplicationEvaluator.evaluate_step(
      "civic_issues",
      "I care about housing affordability in my neighborhood",
      "Housing"
    )

    assert result[:pass]
  end

  # ─── Copy-paste detection tests ───────────────────────────

  test "word_trigrams returns empty set for fewer than 3 words" do
    assert_equal Set.new, MembershipApplicationEvaluator.word_trigrams("hello world")
    assert_equal Set.new, MembershipApplicationEvaluator.word_trigrams("one")
    assert_equal Set.new, MembershipApplicationEvaluator.word_trigrams("")
  end

  test "word_trigrams normalizes punctuation and case" do
    result = MembershipApplicationEvaluator.word_trigrams("Hello, World! Test.")
    assert result.include?("hello world test")
  end

  test "word_trigrams returns correct trigram count" do
    result = MembershipApplicationEvaluator.word_trigrams("one two three four five")
    assert_equal 3, result.size
    assert result.include?("one two three")
    assert result.include?("two three four")
    assert result.include?("three four five")
  end

  test "copy_paste_check with exact copy returns blocked hash" do
    result = MembershipApplicationEvaluator.copy_paste_check(
      "grew_up", Membership::EXAMPLE_ANSWERS["grew_up"]
    )
    assert result
    assert result[:blocked]
    assert_equal "I know this is a long form, but everything about this site relies on knowing more about you so we can give you information that you actually care about. Don't just paste the answers. Write what is true for you.", result[:message]
  end

  test "copy_paste_check with partial copy (2+ sentences) returns blocked" do
    partial = Membership::EXAMPLE_ANSWERS["most_broken"].split(". ").first(2).join(". ") + "."
    result = MembershipApplicationEvaluator.copy_paste_check("most_broken", partial)
    assert result
    assert result[:blocked]
  end

  test "copy_paste_check with original text returns nil" do
    original = "I was born and raised in Oakland, California. My parents worked in healthcare and taught me the importance of community service. I moved to San Francisco after college and have been involved in local politics ever since."
    result = MembershipApplicationEvaluator.copy_paste_check("grew_up", original)
    assert_nil result
  end

  test "copy_paste_check with unknown step returns nil" do
    result = MembershipApplicationEvaluator.copy_paste_check("unknown_step", "some content")
    assert_nil result
  end

  test "copy_paste_check with very short content returns nil" do
    result = MembershipApplicationEvaluator.copy_paste_check("grew_up", "hi")
    assert_nil result
  end

  test "evaluate_step with copied content returns fail without LLM call" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    result = MembershipApplicationEvaluator.evaluate_step(
      "grew_up", Membership::EXAMPLE_ANSWERS["grew_up"]
    )

    assert_not result[:pass]
    assert_match(/Don't just paste the answers/, result[:question])
  ensure
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Stubbed", tool_use: nil })
  end

  test "evaluate_step essays batch with one copied essay returns fail without LLM call" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    result = MembershipApplicationEvaluator.evaluate_step(
      "essays",
      {
        "grew_up" => Membership::EXAMPLE_ANSWERS["grew_up"],
        "civic_anger_story" => "a" * 140,
        "most_broken" => "a" * 140,
        "influential_leader" => "a" * 140
      }
    )

    assert_not result[:pass]
    assert_match(/Don't just paste the answers/, result[:question])
  ensure
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Stubbed", tool_use: nil })
  end

  # ─── GL values & voice guidance tests ─────────────────────

  test "GL_VALUES includes key aligned values" do
    values = MembershipApplicationEvaluator::GL_VALUES
    assert values.include?("YIMBY"), "GL_VALUES should mention YIMBY"
    assert values.include?("Public safety"), "GL_VALUES should mention public safety"
    assert values.include?("merit"), "GL_VALUES should mention merit"
    assert values.include?("Capitalism"), "GL_VALUES should mention capitalism"
    assert values.include?("Patriotism"), "GL_VALUES should mention patriotism"
  end

  test "GL_VALUES includes key opposing values" do
    values = MembershipApplicationEvaluator::GL_VALUES
    assert values.include?("Defund police"), "GL_VALUES should mention defund police"
    assert values.include?("socialism"), "GL_VALUES should mention socialism"
    assert values.include?("DEI-as-ideology"), "GL_VALUES should mention DEI"
    assert values.include?("anti-merit"), "GL_VALUES should mention anti-merit"
  end

  test "VOICE_GUIDANCE references ALIGNED and OPPOSING view handling" do
    guidance = MembershipApplicationEvaluator::VOICE_GUIDANCE
    assert guidance.include?("ALIGNED views"), "VOICE_GUIDANCE should reference ALIGNED views"
    assert guidance.include?("OPPOSING views"), "VOICE_GUIDANCE should reference OPPOSING views"
    assert guidance.include?("affirm warmly"), "VOICE_GUIDANCE should instruct affirming aligned views"
    assert guidance.include?("NEVER validate the politics"), "VOICE_GUIDANCE should instruct neutrality on opposing views"
  end

  test "VOICE_GUIDANCE is embedded in GL_VALUES" do
    guidance = MembershipApplicationEvaluator::VOICE_GUIDANCE
    assert guidance.include?("GARRY'S LIST VALUES"), "VOICE_GUIDANCE should embed GL_VALUES"
  end

  test "step_tool comment description encodes dual behavior" do
    tool = MembershipApplicationEvaluator.send(:step_tool)
    comment_desc = tool[:input_schema][:properties][:comment][:description]
    assert comment_desc.include?("ALIGNED"), "step_tool comment should mention ALIGNED views"
    assert comment_desc.include?("OPPOSING"), "step_tool comment should mention OPPOSING views"
    assert comment_desc.include?("affirm warmly"), "step_tool comment should instruct affirming aligned"
    assert comment_desc.include?("EFFORT only"), "step_tool comment should instruct effort-only for opposing"
  end

  # ─── Voice guidance & tool schema tests ────────────────────

  test "step_tool schema includes comment field" do
    tool = MembershipApplicationEvaluator.send(:step_tool)
    props = tool[:input_schema][:properties]

    assert props.key?(:comment), "step_tool should have comment property"
    assert_includes tool[:input_schema][:required], "comment"
  end

  test "VOICE_GUIDANCE is embedded in all step prompts except essays" do
    %w[civic_issues civic_engagement why_join grew_up civic_anger_story most_broken influential_leader].each do |step|
      prompt = MembershipApplicationEvaluator::STEP_PROMPTS[step]
      assert prompt.include?("curious journalist"), "#{step} prompt should include VOICE_GUIDANCE"
    end
  end

  test "step prompts include selections placeholder for checkbox steps" do
    %w[civic_issues civic_engagement].each do |step|
      assert MembershipApplicationEvaluator::STEP_PROMPTS[step].include?("%{selections}"),
        "#{step} prompt should include selections placeholder"
    end
  end

  # ─── Full evaluation tests ─────────────────────────────────

  test "full evaluation passing returns affinity signals" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "evaluate_application",
        input: {
          pass: true,
          feedback: "",
          affinity_signals: [
            { "signal" => "pro-housing", "valence" => "positive", "evidence" => "Mentions YIMBY" }
          ]
        }
      }]
    })

    evaluator = MembershipApplicationEvaluator.new({
      "civic_issues" => "Housing",
      "civic_engagement" => "Voted",
      "grew_up" => "San Francisco born and raised",
      "civic_anger_story" => "Witnessed tent encampments grow",
      "most_broken" => "Housing costs",
      "influential_leader" => "Scott Wiener"
    })

    result = evaluator.evaluate

    assert result[:pass]
    assert_kind_of Array, result[:affinity_signals]
    assert result[:affinity_signals].length >= 1
  end

  test "full evaluation LLM error fails open and reports to Sentry" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM down"))

    # Verify Rails.error.report is called
    Rails.error.expects(:report).once

    evaluator = MembershipApplicationEvaluator.new({
      "civic_issues" => "Housing",
      "civic_engagement" => "Voted"
    })

    result = evaluator.evaluate

    assert result[:pass]
    assert_equal [], result[:affinity_signals]
  end
end
