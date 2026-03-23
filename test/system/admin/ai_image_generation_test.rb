require "application_system_test_case"

class Admin::AiImageGenerationTest < ApplicationSystemTestCase
  # Minimal 1x1 transparent PNG for test attachments
  TINY_PNG = Base64.decode64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  ).freeze

  setup do
    @admin = users(:admin_user)

    @post = Post.create!(
      title: "Test AI Image Generation Post",
      author: @admin,
      status: "draft"
    )
    @post.update!(content: "San Francisco needs more housing. The YIMBY movement is growing across the Bay Area.")

    # Use inline queue so jobs execute synchronously during tests
    @original_queue_adapter = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :inline

    # Use memory cache so concept polling works
    @original_cache = Rails.cache
    @memory_cache = ActiveSupport::Cache::MemoryStore.new
    Rails.instance_variable_set(:@cache, @memory_cache)

    # Stub AnthropicAdapter for concept generation (ImageConceptService uses Claude)
    concept_json = '{"concepts": ["A luminous bridge of golden doors spanning a misty bay", "Floating houses ascending like lanterns above rolling hills", "A garden of crystal towers growing from cracked earth"]}'
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: concept_json })

    # Stub DALL-E image generation
    images_stub = stub
    images_stub.stubs(:generate).returns({
      "data" => [{ "url" => "https://oai.example.com/test-image.png", "revised_prompt" => "A revised concept" }]
    })
    OpenAI::Client.any_instance.stubs(:images).returns(images_stub)

    # Stub image download
    download_response = stub(success?: true, status: 200, body: TINY_PNG)
    Faraday.stubs(:get).returns(download_response)
  end

  teardown do
    ActiveJob::Base.queue_adapter = @original_queue_adapter
    Rails.instance_variable_set(:@cache, @original_cache)
  end

  test "Generate Image button is visible on edit page" do
    sign_in(@admin)
    visit "/admin/posts/#{@post.id}/edit"

    assert_selector "button", text: "Generate Image"
  end

  test "clicking Generate Image opens modal and shows concepts" do
    sign_in(@admin)
    visit "/admin/posts/#{@post.id}/edit"

    click_button "Generate Image"

    # Modal should open
    assert_selector "dialog[open]", wait: 5

    # Concepts appear as checkbox cards inside the concepts container
    assert_selector '[data-ai-image-target="conceptsContainer"] input[type="checkbox"]', minimum: 2, wait: 15
  end

  test "selecting a concept generates image and adds to gallery" do
    sign_in(@admin)
    visit "/admin/posts/#{@post.id}/edit"

    click_button "Generate Image"

    # Wait for concept checkbox cards to appear
    assert_selector '[data-ai-image-target="conceptsContainer"] input[type="checkbox"]', minimum: 2, wait: 15

    # Select the first concept (checkbox toggles on click)
    first('[data-ai-image-target="conceptsContainer"] input[type="checkbox"]').click

    # Click "Generate Selected" to trigger image generation
    find('[data-ai-image-target="generateBtn"]').click

    # Wait for image generation to complete and card to appear in gallery
    assert_selector '[data-controller="media-actions"]', wait: 30
  end

  test "post with no content shows error" do
    # Create a post with no content
    empty_post = Post.create!(
      title: "Empty Post",
      author: @admin,
      status: "draft"
    )

    sign_in(@admin)
    visit "/admin/posts/#{empty_post.id}/edit"

    click_button "Generate Image"

    # Modal should open and show error about no content
    assert_selector "dialog[open]", wait: 5
    assert_text "no content", wait: 10
  end
end
