# frozen_string_literal: true

require "test_helper"

class VideoResearchServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:one)
    @video_gen = VideoGen.create!(
      topic: "Housing policy in SF",
      instructions: "Find the best clips about zoning reform",
      created_by: @user
    )
    @content_source = content_sources(:garry_tweet)
  end

  test "includes ToolCallingLoop" do
    service = VideoResearchService.new(@video_gen)
    assert_respond_to service, :run_tool_loop
  end

  test "tool_classes includes SearchKnowledgeTool" do
    service = VideoResearchService.new(@video_gen)
    assert_includes service.tool_classes, ChatTools::SearchKnowledgeTool
  end

  test "loop_user returns video_gen created_by" do
    service = VideoResearchService.new(@video_gen)
    assert_equal @user, service.loop_user
  end

  test "research! returns default output when no transcripts" do
    service = VideoResearchService.new(@video_gen)

    # Stub the tool loop to avoid actual LLM call
    service.stubs(:run_tool_loop).returns({ content: "{}", tool_call_log: [] })

    output = service.research!

    assert_equal [], output[:key_moments]
    assert_equal [], output[:themes]
  end

  test "research! parses valid JSON response" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "research_test",
      extracted_text: "Zoning reform is critical for housing affordability",
      transcript_segments: [
        { "text" => "Zoning reform is critical", "start" => 0.0, "end" => 3.0 },
        { "text" => "for housing affordability", "start" => 3.0, "end" => 6.0 }
      ]
    )
    VideoGenSource.create!(video_gen: @video_gen, content_media: media, role: "input")

    research_json = {
      key_moments: [{ timestamp_start: 0.0, timestamp_end: 6.0, label: "Zoning reform point" }],
      themes: ["zoning", "housing"],
      narrative_arc: "A discussion about zoning reform",
      recommended_clips: [{ title: "Zoning Reform", start: 0.0, end: 6.0 }]
    }

    service = VideoResearchService.new(@video_gen)
    service.stubs(:run_tool_loop).returns({ content: research_json.to_json, tool_call_log: [] })

    output = service.research!

    assert_equal 1, output[:key_moments].length
    assert_equal ["zoning", "housing"], output[:themes]
    assert_equal "A discussion about zoning reform", output[:narrative_arc]
    assert_equal 1, output[:recommended_clips].length

    @video_gen.reload
    assert_equal 1, @video_gen.research_output["key_moments"].length
    assert_equal ["zoning", "housing"], @video_gen.research_output["themes"]
  end

  test "research! handles malformed JSON gracefully" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "bad_json_test",
      extracted_text: "Some transcript"
    )
    VideoGenSource.create!(video_gen: @video_gen, content_media: media, role: "input")

    service = VideoResearchService.new(@video_gen)
    service.stubs(:run_tool_loop).returns({ content: "This is not JSON at all", tool_call_log: [] })

    output = service.research!

    assert_equal [], output[:key_moments]
    assert_equal [], output[:themes]
  end
end
