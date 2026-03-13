# frozen_string_literal: true

# AI script generation for VideoGen — takes research output and timestamped
# transcripts to produce a hyper-specific Mosaic prompt.
#
# PIPELINE POSITION
# =================
#
#   VideoGenProcessJob Step 4 (scripting)
#     ├─ Input: research_output + transcripts + instructions
#     ├─ LLM generates structured script + natural language Mosaic prompt
#     └─ Stores in video_gen.video_script + video_gen.script_prompt
#
class VideoScriptService
  include LlmResponseParser
  include VerboseLogging

  def initialize(video_gen, research: nil, llm: nil)
    @video_gen = video_gen
    @research = research || video_gen.research_output
    @llm = llm || AnthropicAdapter.new
    @verbose = false
  end

  def generate_script!
    log "[VideoScriptService].generate_script! - topic: #{@video_gen.topic}"

    messages = build_messages
    response = @llm.chat(
      messages: messages,
      system: system_prompt,
      max_tokens: 4096
    )

    content = response.is_a?(Hash) ? response[:content] : response.to_s
    script = parse_script(content)

    @video_gen.update!(
      video_script: script,
      script_prompt: script[:mosaic_prompt]
    )

    log "[VideoScriptService].generate_script! - done. #{script[:num_clips]} clips, #{script[:target_duration]}s target."
    script
  end

  private

  def system_prompt
    <<~PROMPT
      You are a video editor writing instructions for an AI video editing tool (Mosaic).
      Your job is to take research about video content and produce a hyper-specific prompt
      that tells Mosaic exactly what moments to find and how to cut them.

      Mosaic will WATCH the actual video and find matching moments based on your description.
      Be extremely specific about what to look for — visual cues, spoken words, topics, emotions.

      Respond with a JSON object:
      {
        "title": "Short descriptive title for the clip collection",
        "num_clips": 3,
        "target_duration": 60,
        "mosaic_prompt": "Detailed natural language instructions for Mosaic...",
        "rough_cut_prompt": "Instructions for combining clips into a rough cut (if applicable)...",
        "key_moments": [
          {
            "source_url": "URL of the source video",
            "approx_time": "00:45",
            "label": "Description of the moment"
          }
        ]
      }

      The mosaic_prompt should be 2-4 paragraphs of specific instructions:
      - What topics/moments to find
      - What visual or audio cues to look for
      - What tone or energy level to target
      - Any specific quotes or phrases to capture

      Be opinionated about what makes a great clip:
      - Strong opening hook (first 3 seconds must grab attention)
      - Clear single point per clip
      - Natural ending point (not mid-sentence)
      - Emotional resonance or surprising insight
    PROMPT
  end

  def build_messages
    transcript_summary = gather_transcript_summary

    [{
      role: "user",
      content: <<~MSG
        Topic: #{@video_gen.topic}

        User Instructions: #{@video_gen.instructions}

        Research Output:
        #{JSON.pretty_generate(@research)}

        Transcript Summary:
        #{transcript_summary}

        #{rough_cut_instructions}

        Generate a video script with a Mosaic prompt. Respond with a JSON object.
      MSG
    }]
  end

  def rough_cut_instructions
    if @video_gen.use_rough_cut
      "The user wants a rough cut that combines the clips. Include a rough_cut_prompt."
    else
      "No rough cut needed. Set rough_cut_prompt to null."
    end
  end

  def gather_transcript_summary
    @video_gen.input_media.map.with_index do |media, idx|
      text = media.extracted_text
      next unless text.present?

      # Truncate long transcripts for the script prompt
      truncated = text.length > 2000 ? text[0..2000] + "..." : text
      "=== Video #{idx} ===\n#{truncated}"
    end.compact.join("\n\n")
  end

  def parse_script(content)
    return default_script unless content.present?

    json_match = content.match(/\{[\s\S]*\}/m)
    return default_script unless json_match

    parsed = JSON.parse(json_match[0])
    return default_script unless parsed.is_a?(Hash)

    {
      title: parsed["title"].to_s.presence || @video_gen.topic,
      num_clips: parsed["num_clips"].to_i.clamp(1, 10),
      target_duration: parsed["target_duration"].to_i.clamp(15, 300),
      mosaic_prompt: parsed["mosaic_prompt"].to_s.presence || "",
      rough_cut_prompt: parsed["rough_cut_prompt"]&.to_s,
      key_moments: Array.wrap(parsed["key_moments"])
    }
  rescue JSON::ParserError
    log "[VideoScriptService] - failed to parse script JSON"
    default_script
  end

  def default_script
    {
      title: @video_gen.topic,
      num_clips: 3,
      target_duration: 60,
      mosaic_prompt: "Find the most compelling moments about #{@video_gen.topic}",
      rough_cut_prompt: nil,
      key_moments: []
    }
  end
end
