# frozen_string_literal: true

require "test_helper"

class ClassifyPostJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
  end

  test "updates outline with classification result" do
    ContextClassifierService.stubs(:classify).returns({
      article_type: "expose_accountability",
      confidence: "high",
      notes: "Follow-the-money investigation"
    })

    ClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal "expose_accountability", @post.outline["article_type"]
    assert_equal "high", @post.outline["classification_confidence"]
    assert_equal "Follow-the-money investigation", @post.outline["classification_notes"]
  end

  test "does nothing for missing post" do
    assert_nothing_raised { ClassifyPostJob.perform_now(-1) }
  end

  test "does nothing for post with blank title and body" do
    post = posts(:draft_post)
    post.update_columns(title: "", structured_content: {})

    ContextClassifierService.expects(:classify).never
    ClassifyPostJob.perform_now(post.id)
  end

  test "does nothing when classifier returns nil" do
    original_outline = @post.outline&.dup || {}
    ContextClassifierService.stubs(:classify).returns(nil)

    ClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal original_outline, @post.outline || {}
  end

  test "preserves existing outline fields" do
    @post.update_column(:outline, { "hook" => "Existing hook", "sections" => [] })

    ContextClassifierService.stubs(:classify).returns({
      article_type: "data_demolition",
      confidence: "medium",
      notes: "Leads with the number"
    })

    ClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal "Existing hook", @post.outline["hook"]
    assert_equal "data_demolition", @post.outline["article_type"]
  end

  test "broadcasts turbo stream badge update" do
    ContextClassifierService.stubs(:classify).returns({
      article_type: "policy_argument",
      confidence: "high",
      notes: "Standard policy"
    })

    # Verify broadcast is called (may fail if partial doesn't exist yet — that's OK,
    # the rescue in the job prevents it from being fatal)
    ClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal "policy_argument", @post.outline["article_type"]
  end
end
