require "test_helper"

class PostWriterTools::ReviewImageOptionsToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = Post.create!(
      title: "Test Image Post",
      newsroom: newsrooms(:garrys_list),
      author: @admin,
      status: :draft,
      structured_content: { "body" => "A story about the Golden Gate Bridge." }
    )
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )

    # Stub public_url since test media have no ActiveStorage attachments
    ContentMedia.any_instance.stubs(:public_url).returns("https://cdn.test.com/test-image.png")

    # Create a bundle + media for the post
    @bundle = create_test_bundle
    @media1 = create_test_media(@bundle, "Golden Gate at twilight")
    @media2 = create_test_media(@bundle, "Bridge toll booth looming")

    setup_working_draft([@media1.id, @media2.id], ["Golden Gate at twilight", "Bridge toll booth looming"])

    @tool = PostWriterTools::ReviewImageOptionsTool.new(user: @admin, post: @post.reload, conversation: @conversation)
  end

  # --- show ---

  test "show returns structured summary with image count" do
    result = @tool.call({ "action" => "show" })

    assert_includes result, "2 AI-generated images"
    assert_includes result, "Images"
    assert_includes result, "compare and select"
  end

  test "show fallback when working_draft is nil" do
    @conversation.update!(working_draft: nil)

    # Should reconstruct from DB
    result = @tool.call({ "action" => "show" })
    assert_includes result, "AI-generated images"
  end

  test "show hides bundle section when no bundle photos exist" do
    result = @tool.call({ "action" => "show" })
    # Summary should not mention source photos when there are none
    refute_includes result, "source photos"
  end

  # --- select ---

  test "select valid index sets selected_media_id" do
    result = @tool.call({ "action" => "select", "index" => 2 })

    assert_includes result, "Selected image 2"
    assert_includes result, "set_featured_image"

    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_equal 2, workshop["selected_index"]
    assert_equal @media2.id, workshop["selected_media_id"]
  end

  test "select invalid index returns error" do
    result = @tool.call({ "action" => "select", "index" => 5 })
    assert_includes result, "Invalid index"
  end

  # --- refine ---

  test "refine appends to concept and regenerates" do
    ImageGenerationService.any_instance.stubs(:generate!)

    result = @tool.call({ "action" => "refine", "index" => 1, "refinement" => "make it darker" })

    assert_includes result, "Refined image 1"

    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_includes workshop["concepts"][0], "make it darker"
    assert_not_equal @media1.id, workshop["media_ids"][0] # New media created
  end

  test "refine with content policy error keeps original" do
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError, "Content policy violation"
    )

    original_media_id = @media1.id
    result = @tool.call({ "action" => "refine", "index" => 1, "refinement" => "controversial change" })

    assert_includes result, "failed"

    @conversation.reload
    # Original media_id should still be there
    assert_equal original_media_id, @conversation.working_draft.dig("image_workshop", "media_ids", 0)
  end

  # --- regenerate ---

  test "regenerate creates fresh image from new concept" do
    ImageGenerationService.any_instance.stubs(:generate!)

    result = @tool.call({ "action" => "regenerate", "index" => 2, "new_concept" => "A completely different scene" })

    assert_includes result, "Regenerated image 2"

    @conversation.reload
    workshop = @conversation.working_draft["image_workshop"]
    assert_equal "A completely different scene", workshop["concepts"][1]
    assert_not_equal @media2.id, workshop["media_ids"][1] # New media
  end

  # --- history ---

  test "history returns all AI-generated images for post" do
    result = @tool.call({ "action" => "history" })

    assert_includes result, "Image History"
    assert_includes result, "Golden Gate at twilight"
    assert_includes result, "Bridge toll booth looming"
  end

  # --- generation cap ---

  test "refine enforces per-conversation generation cap" do
    setup_working_draft([@media1.id, @media2.id], ["concept A", "concept B"], generation_count: 30)

    result = @tool.call({ "action" => "refine", "index" => 1, "refinement" => "darker" })
    assert_includes result, "Generation cap reached"
  end

  test "regenerate enforces per-conversation generation cap" do
    setup_working_draft([@media1.id, @media2.id], ["concept A", "concept B"], generation_count: 30)

    result = @tool.call({ "action" => "regenerate", "index" => 1, "new_concept" => "something new" })
    assert_includes result, "Generation cap reached"
  end

  test "refine persists generation_count after successful generation" do
    setup_working_draft([@media1.id, @media2.id], ["concept A", "concept B"], generation_count: 5)
    ImageGenerationService.any_instance.stubs(:generate!)

    @tool.call({ "action" => "refine", "index" => 1, "refinement" => "darker" })

    @conversation.reload
    assert_equal 6, @conversation.working_draft.dig("image_workshop", "generation_count")
  end

  test "refine increments generation_count even on failure" do
    setup_working_draft([@media1.id, @media2.id], ["concept A", "concept B"], generation_count: 5)

    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError, "Content policy violation"
    )

    @tool.call({ "action" => "refine", "index" => 1, "refinement" => "darker" })

    @conversation.reload
    assert_equal 6, @conversation.working_draft.dig("image_workshop", "generation_count")
  end

  # --- error handling ---

  test "returns error when no images exist" do
    # Clear working_draft and use a fresh post with no AI images
    fresh_post = Post.create!(title: "Empty post", newsroom: newsrooms(:garrys_list), author: @admin, status: :draft)
    fresh_convo = ChatConversation.create!(user: @admin, context_type: "Post", context_id: fresh_post.id)
    tool = PostWriterTools::ReviewImageOptionsTool.new(user: @admin, post: fresh_post, conversation: fresh_convo)

    result = tool.call({ "action" => "show" })
    assert_includes result, "No images found"
  end

  private

  def create_test_bundle
    placeholder = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://test-#{SecureRandom.uuid}",
      title: "Test bundle",
      crawl_status: :crawl_complete
    )
    bundle = ContentBundle.create!(
      root_content_source: placeholder,
      bundle_type: :single,
      completeness_status: :bundle_complete,
      metadata: { "created_for" => "test" }
    )
    bundle.content_bundle_items.create!(content_source: placeholder, role: :root, position: 0)
    @post.update_column(:content_bundle_id, bundle.id)
    bundle
  end

  def create_test_media(bundle, concept)
    source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      title: "AI generated test",
      crawl_status: :crawl_complete,
      metadata: { "concept" => concept, "model" => "gpt-image-1.5", "post_id" => @post.id }
    )
    bundle.content_bundle_items.create!(
      content_source: source,
      role: :ai_generated_image,
      position: bundle.content_bundle_items.maximum(:position).to_i + 1
    )
    source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "source" => "ai_generated", "concept" => concept }
    )
  end

  def setup_working_draft(media_ids, concepts, generation_count: 0)
    draft = @conversation.working_draft || {}
    workshop = {
      "concepts" => concepts,
      "media_ids" => media_ids,
      "statuses" => media_ids.map { "ready" },
      "selected_index" => nil,
      "selected_media_id" => nil,
      "status" => "images_ready"
    }
    workshop["generation_count"] = generation_count if generation_count > 0
    draft["image_workshop"] = workshop
    @conversation.update!(working_draft: draft)
  end
end
