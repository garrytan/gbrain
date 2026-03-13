# frozen_string_literal: true

require "test_helper"

class MosaicSubmitServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @user = users(:one)
    @content_source = content_sources(:garry_tweet)
    Rails.application.credentials.stubs(:dig).with(:mosaic, :api_key).returns("mk_test_key")
  end

  def create_video_gen_with_media(status: "scripting", **attrs)
    vg = VideoGen.create!(
      topic: "Housing", instructions: "Test", created_by: @user,
      status: status,
      video_script: { "num_clips" => 3, "target_duration" => 60 },
      script_prompt: "Find housing moments",
      **attrs
    )

    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "youtube", position: 0,
      source_id: "submit_test_#{vg.id}",
      original_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    )
    VideoGenSource.create!(video_gen: vg, content_media: media, role: "input")

    vg
  end

  # ─── collect_video_urls ───────────────────────────────────

  test "collect_video_urls returns YouTube URLs from input media" do
    vg = create_video_gen_with_media
    service = MosaicSubmitService.new(vg)

    urls = service.send(:collect_video_urls)

    assert_equal 1, urls.length
    assert_equal "https://www.youtube.com/watch?v=dQw4w9WgXcQ", urls.first
  end

  test "collect_video_urls falls back to constructed YouTube URL when original_url is nil" do
    vg = create_video_gen_with_media
    vg.input_media.first.update!(original_url: nil)
    service = MosaicSubmitService.new(vg)

    urls = service.send(:collect_video_urls)

    assert_includes urls.first, "youtube.com/watch?v="
  end

  test "collect_video_urls skips media without file or YouTube type" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "scripting", video_script: {}, script_prompt: "test"
    )
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video", position: 0,
      source_id: "no_file_test"
    )
    VideoGenSource.create!(video_gen: vg, content_media: media, role: "input")

    service = MosaicSubmitService.new(vg)
    urls = service.send(:collect_video_urls)

    assert_empty urls
  end

  # ─── build_update_params ──────────────────────────────────

  test "build_update_params includes clips node" do
    vg = create_video_gen_with_media
    service = MosaicSubmitService.new(vg)

    params = service.send(:build_update_params)
    clips_node_id = AppConstants.mosaic[:clips_node_id]

    assert params.key?(clips_node_id)
    assert_equal "Find housing moments", params[clips_node_id][:prompt]
    assert_equal 3, params[clips_node_id][:num_clips]
    assert_equal 60, params[clips_node_id][:target_duration]
  end

  test "build_update_params includes rough_cut node when enabled" do
    vg = create_video_gen_with_media(use_rough_cut: true)
    vg.update!(video_script: { "rough_cut_prompt" => "Combine smoothly" })

    service = MosaicSubmitService.new(vg)
    params = service.send(:build_update_params)
    rough_cut_node_id = AppConstants.mosaic[:rough_cut_node_id]

    assert params.key?(rough_cut_node_id)
    assert_equal "Combine smoothly", params[rough_cut_node_id][:prompt]
    assert_equal "pro", params[rough_cut_node_id][:model_tier]
  end

  test "build_update_params omits rough_cut node when disabled" do
    vg = create_video_gen_with_media(use_rough_cut: false)
    service = MosaicSubmitService.new(vg)

    params = service.send(:build_update_params)
    rough_cut_node_id = AppConstants.mosaic[:rough_cut_node_id]

    refute params.key?(rough_cut_node_id)
  end

  test "build_update_params includes captions node when enabled" do
    vg = create_video_gen_with_media(use_captions: true)
    service = MosaicSubmitService.new(vg)

    params = service.send(:build_update_params)
    captions_node_id = AppConstants.mosaic[:captions_node_id]

    assert params.key?(captions_node_id)
  end

  # ─── build_ignore_nodes ───────────────────────────────────

  test "build_ignore_nodes skips rough_cut and captions by default" do
    vg = create_video_gen_with_media
    service = MosaicSubmitService.new(vg)

    nodes = service.send(:build_ignore_nodes)

    assert_includes nodes, AppConstants.mosaic[:rough_cut_node_id]
    assert_includes nodes, AppConstants.mosaic[:captions_node_id]
    assert_includes nodes, AppConstants.mosaic[:destination_node_id]
  end

  test "build_ignore_nodes does not skip rough_cut when enabled" do
    vg = create_video_gen_with_media(use_rough_cut: true)
    service = MosaicSubmitService.new(vg)

    nodes = service.send(:build_ignore_nodes)

    refute_includes nodes, AppConstants.mosaic[:rough_cut_node_id]
    assert_includes nodes, AppConstants.mosaic[:captions_node_id]
  end

  test "build_ignore_nodes always includes destination_node_id" do
    vg = create_video_gen_with_media(use_rough_cut: true, use_captions: true)
    service = MosaicSubmitService.new(vg)

    nodes = service.send(:build_ignore_nodes)

    assert_includes nodes, AppConstants.mosaic[:destination_node_id]
  end

  # ─── submit! ──────────────────────────────────────────────

  def stub_mosaic_api(run_agent_response: { "run_id" => "run_test_123" }, credits: 10)
    api = mock("mosaic_api")
    api.stubs(:get_credits).returns({ "remaining" => credits })
    if run_agent_response.is_a?(Exception)
      api.stubs(:run_agent).raises(run_agent_response)
    else
      api.stubs(:run_agent).returns(run_agent_response)
    end
    MosaicApiService.stubs(:new).returns(api)
    api
  end

  # ─── dedup guard ────────────────────────────────────────

  test "submit! skips when already submitted with real run_id" do
    vg = create_video_gen_with_media
    vg.update!(mosaic_run_id: "run_already_done")

    service = MosaicSubmitService.new(vg)
    result = service.submit!

    assert_equal "run_already_done", result
  end

  test "submit! proceeds when run_id is a placeholder" do
    vg = create_video_gen_with_media
    vg.update!(mosaic_run_id: "pending_abc123")

    stub_mosaic_api(run_agent_response: { "run_id" => "run_replaced" })

    service = MosaicSubmitService.new(vg)
    result = service.submit!

    assert_equal "run_replaced", result
    assert_equal "run_replaced", vg.reload.mosaic_run_id
  end

  # ─── credits check ─────────────────────────────────────

  test "submit! raises MosaicClientError when no credits available" do
    vg = create_video_gen_with_media
    stub_mosaic_api(credits: 0)

    service = MosaicSubmitService.new(vg)

    error = assert_raises(MosaicApiService::MosaicClientError) do
      service.submit!
    end
    assert_match(/Insufficient Mosaic credits/, error.message)
  end

  test "submit! proceeds when credits are available" do
    vg = create_video_gen_with_media
    stub_mosaic_api(credits: 5)

    service = MosaicSubmitService.new(vg)
    result = service.submit!

    assert_equal "run_test_123", result
  end

  # ─── submit! core behavior ─────────────────────────────

  test "submit! raises when no video URLs available" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "scripting", video_script: {}, script_prompt: "test"
    )

    stub_mosaic_api

    service = MosaicSubmitService.new(vg)

    assert_raises(RuntimeError, "No video URLs to submit") do
      service.submit!
    end
  end

  test "submit! stores mosaic_agent_id and optimistic run_id before API call" do
    vg = create_video_gen_with_media
    stub_mosaic_api(run_agent_response: { "run_id" => "run_real_123" })

    service = MosaicSubmitService.new(vg)
    service.submit!

    vg.reload
    assert_equal AppConstants.mosaic[:default_agent_id], vg.mosaic_agent_id
    assert_equal "run_real_123", vg.mosaic_run_id
    assert_equal "mosaic_queued", vg.status
  end

  test "submit! raises when API returns nil run_id" do
    vg = create_video_gen_with_media
    stub_mosaic_api(run_agent_response: { "status" => "ok" })

    service = MosaicSubmitService.new(vg)

    assert_raises(RuntimeError, /no run_id/) do
      service.submit!
    end

    vg.reload
    assert_nil vg.mosaic_run_id
  end

  test "submit! clears placeholder run_id on API failure" do
    vg = create_video_gen_with_media
    stub_mosaic_api(run_agent_response: MosaicApiService::MosaicServerError.new("500"))

    service = MosaicSubmitService.new(vg)

    assert_raises(MosaicApiService::MosaicServerError) do
      service.submit!
    end

    vg.reload
    assert_nil vg.mosaic_run_id
  end

  test "submit! enqueues MosaicPollStatusJob as defensive fallback" do
    vg = create_video_gen_with_media
    stub_mosaic_api(run_agent_response: { "run_id" => "run_poll_test" })

    service = MosaicSubmitService.new(vg)

    assert_enqueued_with(job: MosaicPollStatusJob) do
      service.submit!
    end
  end

  test "submit! returns run_id on success" do
    vg = create_video_gen_with_media
    stub_mosaic_api(run_agent_response: { "run_id" => "run_return_test" })

    service = MosaicSubmitService.new(vg)
    result = service.submit!

    assert_equal "run_return_test", result
  end

  # ─── build_callback_url ───────────────────────────────────

  test "build_callback_url uses webhook_base_url when configured" do
    vg = create_video_gen_with_media
    service = MosaicSubmitService.new(vg)

    url = service.send(:build_callback_url)

    # Development config has ngrok URL
    assert url.end_with?("/webhooks/mosaic")
  end
end
