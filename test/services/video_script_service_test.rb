# frozen_string_literal: true

require "test_helper"

class VideoScriptServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:one)
    @video_gen = VideoGen.create!(
      topic: "Housing policy",
      instructions: "Create clips about zoning reform",
      created_by: @user,
      research_output: {
        key_moments: [{ timestamp_start: 10.0, label: "Key point" }],
        themes: ["zoning"],
        narrative_arc: "Discussion about reform",
        recommended_clips: [{ title: "Reform clip", start: 10.0, end: 30.0 }]
      }
    )
    @content_source = content_sources(:garry_tweet)
  end

  test "generate_script! produces valid script structure" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "script_test",
      extracted_text: "Zoning reform is the key to affordable housing."
    )
    VideoGenSource.create!(video_gen: @video_gen, content_media: media, role: "input")

    script_json = {
      title: "Zoning Reform Highlights",
      num_clips: 2,
      target_duration: 45,
      mosaic_prompt: "Find moments where the speaker discusses zoning reform...",
      rough_cut_prompt: nil,
      key_moments: [{ source_url: "test", approx_time: "00:10", label: "Key point" }]
    }

    mock_llm = mock("llm")
    mock_llm.expects(:chat).returns({ content: script_json.to_json })

    service = VideoScriptService.new(@video_gen, llm: mock_llm)
    script = service.generate_script!

    assert_equal "Zoning Reform Highlights", script[:title]
    assert_equal 2, script[:num_clips]
    assert_equal 45, script[:target_duration]
    assert_includes script[:mosaic_prompt], "zoning reform"

    @video_gen.reload
    assert_equal script[:mosaic_prompt], @video_gen.script_prompt
    assert_equal "Zoning Reform Highlights", @video_gen.video_script["title"]
    assert_equal 2, @video_gen.video_script["num_clips"]
  end

  test "generate_script! handles malformed JSON with defaults" do
    mock_llm = mock("llm")
    mock_llm.expects(:chat).returns({ content: "Not valid JSON response" })

    service = VideoScriptService.new(@video_gen, llm: mock_llm)
    script = service.generate_script!

    assert_equal "Housing policy", script[:title]
    assert_equal 3, script[:num_clips]
    assert_equal 60, script[:target_duration]
    assert_includes script[:mosaic_prompt], "Housing policy"
  end

  test "generate_script! includes rough_cut_prompt when use_rough_cut is true" do
    @video_gen.update!(use_rough_cut: true)

    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "rough_cut_test",
      extracted_text: "Some transcript"
    )
    VideoGenSource.create!(video_gen: @video_gen, content_media: media, role: "input")

    script_json = {
      title: "Test",
      num_clips: 1,
      target_duration: 30,
      mosaic_prompt: "Test prompt",
      rough_cut_prompt: "Combine clips with smooth transitions",
      key_moments: []
    }

    mock_llm = mock("llm")
    mock_llm.expects(:chat).returns({ content: script_json.to_json })

    service = VideoScriptService.new(@video_gen, llm: mock_llm)
    script = service.generate_script!

    assert_equal "Combine clips with smooth transitions", script[:rough_cut_prompt]
  end
end
