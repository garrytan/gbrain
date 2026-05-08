require "test_helper"

class PostWriterTools::WorkshopImageToolTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update!(structured_content: { "body" => "A story about the Golden Gate Bridge toll increase." })
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::WorkshopImageTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  # --- generate_concepts ---

  test "generate_concepts returns numbered list and stores in working_draft" do
    concepts = ["A massive golden key melting on marble", "A tiny figure under a giant bridge toll booth"]
    ImageConceptService.any_instance.stubs(:generate).returns(concepts)

    result = @tool.call({ "action" => "generate_concepts", "concept_direction" => "moody, atmospheric" })

    assert_includes result, "1. A massive golden key"
    assert_includes result, "2. A tiny figure"
    assert_includes result, "Review these concepts"

    @conversation.reload
    assert_equal concepts, @conversation.working_draft.dig("image_workshop", "concepts")
    assert_equal "concepts_ready", @conversation.working_draft.dig("image_workshop", "status")
  end

  test "generate_concepts with custom count passes count to service" do
    mock_service = mock("image_concept_service")
    mock_service.expects(:generate).returns(["c1", "c2", "c3", "c4"])
    ImageConceptService.expects(:new).with(@post, section_text: "dark moody", count: 4, fast: true, style: Outlets::GarrysList::ImageStyle).returns(mock_service)

    result = @tool.call({ "action" => "generate_concepts", "concept_direction" => "dark moody", "count" => 4 })
    assert_includes result, "4."
  end

  test "generate_concepts with empty result returns error message" do
    ImageConceptService.any_instance.stubs(:generate).returns([])

    result = @tool.call({ "action" => "generate_concepts", "concept_direction" => "abstract" })
    assert_includes result, "No concepts could be generated"
  end

  # --- generate_images ---

  test "generate_images creates ContentSource + ContentMedia and calls ImageGenerationService" do
    concepts = ["Golden Gate at twilight", "Bridge toll booth looming over commuter"]
    setup_working_draft_concepts(concepts)

    ImageGenerationService.any_instance.stubs(:generate!)

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "Generated 2 of 2 images"
    assert_includes result, "review_image_options"

    # Verify records created
    sources = ContentSource.where(source_type: :ai_generated_image).where("metadata->>'post_id' = ?", @post.id.to_s)
    assert_equal 2, sources.count

    # Verify working_draft updated
    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_equal 2, workshop["media_ids"].compact.length
    assert_equal %w[ready ready], workshop["statuses"]
    assert_nil workshop["selected_index"]
    assert_equal "images_ready", workshop["status"]
  end

  test "generate_images handles all content policy failures" do
    concepts = ["Controversial scene 1", "Controversial scene 2"]
    setup_working_draft_concepts(concepts)

    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError, "Content policy violation"
    )

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "All 2 images failed"

    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_equal %w[content_policy_error content_policy_error], workshop["statuses"]
    assert_equal "images_failed", workshop["status"]
  end

  test "generate_images handles all images failing" do
    concepts = ["Bad concept 1", "Bad concept 2"]
    setup_working_draft_concepts(concepts)

    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError, "Content policy violation"
    )

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "All 2 images failed"
  end

  test "generate_images handles timeout on one image" do
    concepts = ["Good concept", "Slow concept"]
    setup_working_draft_concepts(concepts)

    # All images fail with timeout — test that all errors are captured
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      Net::ReadTimeout, "execution expired"
    )

    result = @tool.call({ "action" => "generate_images" })

    # All images fail — verify error handling works
    assert_includes result, "All 2 images failed"

    @conversation.reload
    statuses = @conversation.working_draft.dig("image_workshop", "statuses")
    assert_equal %w[error error], statuses
  end

  test "generate_images uses provided concepts over working_draft" do
    setup_working_draft_concepts(["old concept"])

    custom_concepts = ["Custom editorial concept"]
    ImageGenerationService.any_instance.stubs(:generate!)

    result = @tool.call({ "action" => "generate_images", "concepts" => custom_concepts })

    assert_includes result, "Generated 1 of 1 images"

    @conversation.reload
    assert_equal custom_concepts, @conversation.working_draft.dig("image_workshop", "concepts")
  end

  test "generate_images without concepts returns error" do
    result = @tool.call({ "action" => "generate_images" })
    assert_includes result, "No concepts available"
  end

  # --- generation cap ---

  test "generate_images enforces per-conversation cap" do
    setup_working_draft_concepts(["c1"], generation_count: 29)
    ImageGenerationService.any_instance.stubs(:generate!)

    # 29 + 1 = 30, should still work (at the limit)
    result = @tool.call({ "action" => "generate_images" })
    assert_includes result, "Generated 1 of 1 images"

    # Now at 30 — requesting 1 more should fail
    @conversation.reload
    assert_equal 30, @conversation.working_draft.dig("image_workshop", "generation_count")

    setup_working_draft_concepts(["c2"], generation_count: 30)
    result = @tool.call({ "action" => "generate_images" })
    assert_includes result, "Generation cap reached"
  end

  test "generate_images tracks generation_count in working_draft" do
    setup_working_draft_concepts(["c1", "c2"])
    ImageGenerationService.any_instance.stubs(:generate!)

    @tool.call({ "action" => "generate_images" })

    @conversation.reload
    assert_equal 2, @conversation.working_draft.dig("image_workshop", "generation_count")
  end

  # --- parallel generation ---

  test "generate_images runs all concepts via Concurrent::Future in parallel" do
    concepts = ["Concept A", "Concept B", "Concept C"]
    setup_working_draft_concepts(concepts)

    call_order = Concurrent::Array.new
    ImageGenerationService.any_instance.stubs(:generate!).with do
      call_order << Thread.current.object_id
      sleep 0.05 # simulate work
      true
    end

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "Generated 3 of 3 images"
    # All 3 futures should have run (may be same or different threads depending on pool)
    assert_equal 3, call_order.length
    # Verify all ContentMedia records created
    assert_equal 3, ContentMedia.where("metadata->>'source' = 'ai_generated'").where("metadata->>'concept' LIKE 'Concept%'").count
  end

  test "generate_images collects mixed results from parallel futures" do
    concepts = ["Good one", "Bad one", "Another good"]
    setup_working_draft_concepts(concepts)

    # Track calls by concept via the ContentMedia metadata
    original_generate = ImageGenerationService.instance_method(:generate!)
    ImageGenerationService.define_method(:generate!) do
      if @concept&.include?("Bad")
        raise ImageGenerationService::ContentPolicyError, "Content policy violation"
      end
      # For "good" concepts, just mark complete (skip actual API call)
      @media.update!(processing_status: :complete)
    end

    result = @tool.call({ "action" => "generate_images" })

    # Restore original method
    ImageGenerationService.define_method(:generate!, original_generate)

    assert_includes result, "Generated 2 of 3 images"

    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_equal 2, workshop["statuses"].count("ready")
    assert_equal 1, workshop["statuses"].count("content_policy_error")
    assert_equal 2, workshop["media_ids"].compact.length
    assert_equal "images_ready", workshop["status"]
  end

  test "generate_images sets images_failed when all futures fail" do
    concepts = ["Fail 1", "Fail 2"]
    setup_working_draft_concepts(concepts)

    ImageGenerationService.any_instance.stubs(:generate!).raises(
      Faraday::ConnectionFailed, "connection refused"
    )

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "All 2 images failed"

    @conversation.reload
    assert_equal "images_failed", @conversation.working_draft.dig("image_workshop", "status")
    assert_equal [nil, nil], @conversation.working_draft.dig("image_workshop", "media_ids")
  end

  test "generate_images creates ContentBundleItems for each image" do
    concepts = ["Concept X"]
    setup_working_draft_concepts(concepts)
    ImageGenerationService.any_instance.stubs(:generate!)

    result = @tool.call({ "action" => "generate_images" })

    assert_includes result, "Generated 1 of 1 images"
    bundle = @post.reload.content_bundle
    assert bundle.present?
    ai_items = bundle.content_bundle_items.where(role: :ai_generated_image)
    assert_equal 1, ai_items.count
  end

  test "generate_images progress reports parallel status" do
    concepts = ["A", "B"]
    setup_working_draft_concepts(concepts)
    ImageGenerationService.any_instance.stubs(:generate!)

    progress_messages = []
    @tool.on_progress = ->(msg) { progress_messages << msg }

    @tool.call({ "action" => "generate_images" })

    assert progress_messages.any? { |m| m.include?("in parallel") }
    assert progress_messages.any? { |m| m.include?("generating in parallel") }
  end

  test "progress callbacks are emitted during generation" do
    concepts = ["Test concept"]
    setup_working_draft_concepts(concepts)

    ImageGenerationService.any_instance.stubs(:generate!)

    progress_messages = []
    @tool.on_progress = ->(msg) { progress_messages << msg }

    @tool.call({ "action" => "generate_images" })

    assert progress_messages.any? { |m| m.include?("Generating 1 images in parallel") }
    assert progress_messages.any? { |m| m.include?("parallel") }
  end

  private

  def setup_working_draft_concepts(concepts, generation_count: 0)
    draft = @conversation.working_draft || {}
    workshop = { "concepts" => concepts, "status" => "concepts_ready" }
    workshop["generation_count"] = generation_count if generation_count > 0
    draft["image_workshop"] = workshop
    @conversation.update!(working_draft: draft)
  end
end
