require "test_helper"

class PostWriterJobTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update_columns(
      structured_content: {
        "title" => "Test Post",
        "subtitle" => "A test subtitle",
        "body" => "## Section One\n\nFirst section content with details.\n\n## Section Two\n\nSecond section content here.\n\n## Section Three\n\nThird section wrapping up.",
        "tldr" => "Test TLDR"
      },
      outline: {
        "article_type" => "analysis",
        "sections" => [
          { "header" => "Section One", "key_points" => ["Point A"] },
          { "header" => "Section Two", "key_points" => ["Point B"] },
          { "header" => "Section Three", "key_points" => ["Point C"] }
        ]
      },
      generation_status: "generating",
      async_job_type: "writer_edit",
      async_job_started_at: Time.current,
      generated_at: 1.hour.ago
    )
    @bundle = @post.content_bundle
  end

  # ─── Section parsing ───────────────────────────────────────

  test "parse_sections splits body by ## headers" do
    job = PostWriterJob.new
    sections = job.send(:parse_sections, @post.structured_content["body"])
    assert_equal 3, sections.length
    assert_equal "Section One", sections[0][:header]
    assert_equal "Section Two", sections[1][:header]
    assert_equal "Section Three", sections[2][:header]
    assert_includes sections[0][:content], "First section content"
  end

  test "parse_sections handles body with no headers" do
    job = PostWriterJob.new
    sections = job.send(:parse_sections, "Just a paragraph with no headers.")
    assert_equal 1, sections.length
    assert_nil sections[0][:header]
    assert_includes sections[0][:content], "Just a paragraph"
  end

  # ─── Plan validation ───────────────────────────────────────

  test "validate_plan rejects missing edits" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: nil })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("Missing edits")
  end

  test "validate_plan rejects invalid edit type" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: [{ type: "nuke_everything" }] })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("invalid type")
  end

  test "validate_plan rejects revise_section without section_index" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: [{ type: "revise_section" }] })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("section_index")
  end

  test "validate_plan accepts valid plan" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [
        { type: "revise_section", section_index: 0, editorial_notes: "Fix the lede" },
        { type: "source_audit" }
      ]
    })
    errors = job.send(:validate_plan)
    assert_empty errors
  end

  # ─── Source audit step ─────────────────────────────────────

  test "source_audit step calls SourceAuditService" do
    skip "Requires content_bundle with source_urls" unless @bundle&.respond_to?(:source_urls)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)

    SourceAuditService.any_instance.stubs(:audit).returns({
      patched_body: @post.structured_content["body"],
      audit: { claims_found: 2, claims_sourced: 2 }
    })

    job.send(:run_source_audit)
  end

  # ─── Notify conversation ───────────────────────────────────

  test "notify_conversation posts success message" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [
      { step: 1, type: "revise_section", status: "done" },
      { step: 2, type: "source_audit", status: "done" }
    ])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })

    job.send(:notify_conversation!, 2, 0)

    msg = conversation.chat_messages.last
    assert_equal "assistant", msg.role
    assert_includes msg.content, "All 2 changes applied successfully"
  end

  test "notify_conversation reports partial failure" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [
      { step: 1, type: "revise_section", status: "done" },
      { step: 2, type: "revise_section", status: "failed", error: "Timeout" }
    ])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })

    job.send(:notify_conversation!, 1, 1)

    msg = conversation.chat_messages.last
    assert_includes msg.content, "partially complete"
    assert_includes msg.content, "Timeout"
  end

  # ─── Concurrency key accepts 2 positional args ───────────

  test "limits_concurrency key lambda accepts post_id and edit_plan_json" do
    # Bug fix: lambda had (post_id, **) but perform passes 2 positional args
    key_proc = PostWriterJob.concurrency_key
    assert_nothing_raised do
      result = key_proc.call(@post.id, '{"edits":[]}', conversation_id: 42)
      assert_equal "post_generation_#{@post.id}", result
    end
  end
end
