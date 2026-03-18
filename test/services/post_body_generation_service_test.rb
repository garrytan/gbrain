require "test_helper"

class PostBodyGenerationServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update_columns(
      outline_only: true,
      outline: {
        "article_type" => "analysis",
        "hook" => "Test Article About Policy",
        "sections" => [
          { "header" => "Section One", "key_points" => ["Point A"] },
          { "header" => "Section Two", "key_points" => ["Point B"] }
        ],
        "closing" => "Wrap up"
      },
      structured_content: {
        "title" => "Outline Draft",
        "subtitle" => nil,
        "body" => nil,
        "tldr" => nil
      },
      research_briefing: { "narrative_threads" => ["thread 1"] },
      research_context: { "key_facts" => ["fact 1"] }
    )
  end

  test "raises without content bundle" do
    @post.content_bundle&.destroy
    @post.reload
    service = PostBodyGenerationService.new(@post)
    assert_raises(RuntimeError, "Cannot generate without content bundle") { service.generate! }
  end

  test "raises without outline" do
    @post.update_column(:outline, nil)
    service = PostBodyGenerationService.new(@post)
    assert_raises(RuntimeError, "Cannot generate without outline") { service.generate! }
  end

  test "raises when LLM produces no body" do
    skip "Requires LLM stubbing" unless respond_to?(:stub)
    # PostBodyGenerationService includes PostGenerationCore which calls generate_with_tool_use
    # If that returns structured content with blank body, the service should raise
    service = PostBodyGenerationService.new(@post)
    service.stubs(:generate_with_tool_use).returns([{ title: "Test", body: nil }, "raw"])
    assert_raises(RuntimeError, "Body generation produced no body text") { service.generate! }
  end
end
