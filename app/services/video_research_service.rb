# frozen_string_literal: true

# AI research phase for VideoGen — analyzes timestamped transcripts and finds
# key moments, themes, and narrative arcs using an agentic loop with RAG tools.
#
# PIPELINE POSITION
# =================
#
#   VideoGenProcessJob Step 3 (researching)
#     ├─ Gathers timestamped transcripts from input_media
#     ├─ Agentic loop with search_knowledge tool (RAG)
#     └─ Stores structured output in video_gen.research_output
#
# Uses ToolCallingLoop for agentic research, same as ChatResponderService.
#
class VideoResearchService
  include ToolCallingLoop
  include VerboseLogging

  TOOLS = [
    ChatTools::SearchKnowledgeTool
  ].freeze

  MAX_ITERATIONS = 5

  def initialize(video_gen, llm: nil)
    @video_gen = video_gen
    @llm = llm || AnthropicAdapter.new
    @verbose = false
  end

  def research!
    log "[VideoResearchService].research! - topic: #{@video_gen.topic}"

    transcripts = gather_transcripts
    if transcripts.empty?
      log "[VideoResearchService].research! - no transcripts available"
      return { key_moments: [], themes: [], narrative_arc: "", recommended_clips: [] }
    end

    messages = build_messages(transcripts)
    result = run_tool_loop(messages)

    output = parse_research_output(result[:content])
    @video_gen.update!(research_output: output)

    log "[VideoResearchService].research! - done. #{output[:key_moments]&.length || 0} key moments found."
    output
  end

  # ─── ToolCallingLoop interface ──────────────────────────────

  def tool_classes
    TOOLS
  end

  def loop_system_prompt
    <<~PROMPT
      You are a video research analyst for Garry's List, a civic engagement platform.
      Your job is to analyze video transcripts and identify the most compelling moments
      for creating short social media clips.

      You have access to a knowledge search tool to find related content in our database.
      Use it to understand the broader context of topics discussed in the videos.

      After your research, respond with a JSON object containing:
      {
        "key_moments": [
          {
            "timestamp_start": 45.0,
            "timestamp_end": 90.0,
            "label": "Speaker makes key point about housing",
            "source_index": 0,
            "quote": "The actual quote from transcript"
          }
        ],
        "themes": ["housing policy", "zoning reform"],
        "narrative_arc": "Brief description of the overall narrative",
        "recommended_clips": [
          {
            "title": "Short clip title",
            "start": 45.0,
            "end": 90.0,
            "source_index": 0,
            "why": "Why this moment is compelling"
          }
        ]
      }

      Focus on moments that are:
      - Emotionally compelling or surprising
      - Clear and concise (good for short clips)
      - Relevant to civic engagement topics
      - Self-contained (understandable without context)
    PROMPT
  end

  def loop_llm_client
    @llm
  end

  def loop_user
    @video_gen.created_by
  end

  def loop_max_iterations
    MAX_ITERATIONS
  end

  private

  def gather_transcripts
    @video_gen.input_media.map.with_index do |media, idx|
      segments = media.transcript_segments
      text = media.extracted_text

      next unless text.present?

      formatted = if segments.present?
        segments.map do |seg|
          timestamp = format_timestamp(seg["start"])
          "[#{timestamp}] #{seg["text"]}"
        end.join("\n")
      else
        text
      end

      { index: idx, media_id: media.id, transcript: formatted }
    end.compact
  end

  def build_messages(transcripts)
    transcript_text = transcripts.map do |t|
      "=== Video #{t[:index]} (Media ##{t[:media_id]}) ===\n#{t[:transcript]}"
    end.join("\n\n")

    [{
      role: "user",
      content: <<~MSG
        Topic: #{@video_gen.topic}

        Instructions: #{@video_gen.instructions}

        Here are the timestamped transcripts from #{transcripts.length} video(s):

        #{transcript_text}

        Please analyze these transcripts, search for relevant context in our knowledge base,
        and identify the best moments for short video clips. Respond with a JSON object.
      MSG
    }]
  end

  def parse_research_output(content)
    return default_output unless content.present?

    # Try to extract JSON from LLM response
    json_match = content.match(/\{[\s\S]*\}/m)
    return default_output unless json_match

    parsed = JSON.parse(json_match[0])
    return default_output unless parsed.is_a?(Hash)

    {
      key_moments: Array.wrap(parsed["key_moments"]),
      themes: Array.wrap(parsed["themes"]),
      narrative_arc: parsed["narrative_arc"].to_s,
      recommended_clips: Array.wrap(parsed["recommended_clips"])
    }
  rescue JSON::ParserError
    log "[VideoResearchService] - failed to parse research output JSON"
    default_output
  end

  def default_output
    { key_moments: [], themes: [], narrative_arc: "", recommended_clips: [] }
  end

  def format_timestamp(seconds)
    return "00:00" unless seconds
    mins = (seconds / 60).floor
    secs = (seconds % 60).floor
    format("%02d:%02d", mins, secs)
  end
end
