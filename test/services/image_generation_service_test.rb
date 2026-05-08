require "test_helper"

class ImageGenerationServiceTest < ActiveSupport::TestCase
  # Minimal 1x1 transparent PNG for test attachments
  TINY_PNG = Base64.decode64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  ).freeze

  TINY_PNG_B64 = Base64.strict_encode64(TINY_PNG).freeze

  setup do
    @source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      title: "Test AI image",
      crawl_status: :crawl_complete,
      metadata: { "concept" => "test concept", "post_id" => 1 }
    )
    @media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading,
      metadata: { "source" => "ai_generated" }
    )
  end

  def stub_image_api_url_response
    OpenAI::Client.any_instance.stubs(:images).returns(
      stub(generate: {
        "data" => [{ "url" => "https://oai.example.com/image.png" }]
      })
    )
    stub_image_download
  end

  def stub_image_api_base64_response
    OpenAI::Client.any_instance.stubs(:images).returns(
      stub(generate: {
        "data" => [{ "b64_json" => TINY_PNG_B64 }]
      })
    )
  end

  def stub_image_download(body: TINY_PNG, status: 200)
    Faraday.stubs(:get).returns(
      stub(success?: status == 200, status: status, body: body)
    )
  end

  test "happy path with URL response: generates, downloads, attaches, marks complete" do
    stub_image_api_url_response

    service = ImageGenerationService.new(media: @media, concept: "A forest of doors")
    service.generate!

    @media.reload
    assert_equal "complete", @media.processing_status
    assert @media.file.attached?
    assert @media.content_hash.present?
  end

  test "happy path with base64 response: decodes, attaches, marks complete" do
    stub_image_api_base64_response

    service = ImageGenerationService.new(media: @media, concept: "A forest of doors")
    service.generate!

    @media.reload
    assert_equal "complete", @media.processing_status
    assert @media.file.attached?
    assert_equal Digest::SHA256.hexdigest(TINY_PNG), @media.content_hash
  end

  test "content policy rejection raises ContentPolicyError" do
    error_body = { "error" => { "code" => "content_policy_violation", "message" => "Blocked by safety" } }.to_json

    images_stub = stub
    images_stub.stubs(:generate).raises(
      Faraday::BadRequestError.new(nil, { status: 400, body: error_body })
    )
    OpenAI::Client.any_instance.stubs(:images).returns(images_stub)

    service = ImageGenerationService.new(media: @media, concept: "Political concept")
    assert_raises(ImageGenerationService::ContentPolicyError) do
      service.generate!
    end
  end

  test "raises error when API returns no image data" do
    OpenAI::Client.any_instance.stubs(:images).returns(
      stub(generate: { "data" => [{ "url" => nil, "b64_json" => nil }] })
    )

    service = ImageGenerationService.new(media: @media, concept: "test")
    error = assert_raises(RuntimeError) do
      service.generate!
    end
    assert_match(/no image data/, error.message)
  end

  test "raises error when download returns non-200" do
    OpenAI::Client.any_instance.stubs(:images).returns(
      stub(generate: { "data" => [{ "url" => "https://oai.example.com/image.png" }] })
    )
    Faraday.stubs(:get).returns(stub(success?: false, status: 403, body: "Forbidden"))

    service = ImageGenerationService.new(media: @media, concept: "test")
    error = assert_raises(RuntimeError) do
      service.generate!
    end
    assert_match(/download failed.*403/i, error.message)
  end

  test "raises error when download returns empty data" do
    OpenAI::Client.any_instance.stubs(:images).returns(
      stub(generate: { "data" => [{ "url" => "https://oai.example.com/image.png" }] })
    )
    stub_image_download(body: "")

    service = ImageGenerationService.new(media: @media, concept: "test")
    error = assert_raises(RuntimeError) do
      service.generate!
    end
    assert_match(/empty data/, error.message)
  end

  test "raises RecordNotFound when media is deleted" do
    @media.destroy!

    assert_raises(ActiveRecord::RecordNotFound) do
      media = ContentMedia.find(@media.id)
      ImageGenerationService.new(media: media, concept: "test").generate!
    end
  end

  test "prompt includes concept and style text" do
    prompt_captured = nil
    images_mock = stub
    images_mock.stubs(:generate).with do |params|
      prompt_captured = params[:parameters][:prompt]
      true
    end.returns({ "data" => [{ "url" => "https://oai.example.com/image.png" }] })
    OpenAI::Client.any_instance.stubs(:images).returns(images_mock)
    stub_image_download

    service = ImageGenerationService.new(media: @media, concept: "A melting clock on a bridge")
    service.generate!

    assert prompt_captured.include?("A melting clock on a bridge")
    assert prompt_captured.include?("Atmospheric Surrealism")
    assert prompt_captured.include?("16:9")
  end

  test "stores the style key on the content source metadata" do
    stub_image_api_url_response

    ImageGenerationService.new(media: @media, concept: "test").generate!

    assert_equal "garrys_list", @media.content_source.reload.metadata["image_style"]
  end

  test "passing style: swaps the visual idiom in the generated prompt" do
    prompt_captured = nil
    images_mock = stub
    images_mock.stubs(:generate).with do |params|
      prompt_captured = params[:parameters][:prompt]
      true
    end.returns({ "data" => [{ "url" => "https://oai.example.com/image.png" }] })
    OpenAI::Client.any_instance.stubs(:images).returns(images_mock)
    stub_image_download

    ImageGenerationService.new(
      media: @media,
      concept: "A treasure chest in a tile-floored room",
      style: Outlets::RootAccess::ImageStyle
    ).generate!

    assert_match(/8-bit|pixel art|gameplay screen/i, prompt_captured)
    assert_match(/NES/, prompt_captured)
    refute_match(/Atmospheric Surrealism/, prompt_captured)
  end

  test "sets width and height in metadata after generation" do
    stub_image_api_url_response

    service = ImageGenerationService.new(media: @media, concept: "A forest of doors")
    service.generate!

    @media.reload
    assert_equal 1536, @media.metadata["width"]
    assert_equal 1024, @media.metadata["height"]
    # Preserves existing metadata
    assert_equal "ai_generated", @media.metadata["source"]
  end

  test "content hash is stored correctly" do
    stub_image_api_url_response

    service = ImageGenerationService.new(media: @media, concept: "test")
    service.generate!

    @media.reload
    expected_hash = Digest::SHA256.hexdigest(TINY_PNG)
    assert_equal expected_hash, @media.content_hash
  end
end
