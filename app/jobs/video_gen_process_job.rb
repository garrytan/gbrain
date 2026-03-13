# frozen_string_literal: true

# 4-step pipeline for VideoGen processing.
#
# PIPELINE STEPS (idempotent — skip if already past)
# ===================================================
#
#   Step 1 (processing_urls): VideoGenUrlProcessor → find video ContentMedia
#   Step 2 (transcribing):    Whisper/Supadata → timestamped transcript_segments
#   Step 3 (researching):     VideoResearchService → agentic loop + RAG
#   Step 4 (scripting):       VideoScriptService → Mosaic prompt
#     → enqueue MosaicSubmitJob
#
class VideoGenProcessJob < ApplicationJob
  include GracefulShutdown
  include VerboseLogging

  queue_as :high
  limits_concurrency to: 1, key: ->(vg_id, **) { "video_gen_#{vg_id}" }

  TRANSCRIPTION_TIMEOUT = 300 # seconds per video

  def kill_file_name = "video_gen"

  def perform(video_gen_id, verbose: false)
    @video_gen = VideoGen.find(video_gen_id)
    @verbose = verbose
    self.verbose_logging = verbose

    log "[VideoGenProcessJob] Starting pipeline for VideoGen ##{video_gen_id}"

    step_1_process_urls
    step_2_transcribe
    step_3_research
    step_4_script

    if @video_gen.reload.past_status?("mosaic_queued")
      log "[VideoGenProcessJob] Pipeline complete, skipping MosaicSubmitJob — already #{@video_gen.status}"
    else
      MosaicSubmitJob.perform_later(video_gen_id)
      log "[VideoGenProcessJob] Pipeline complete, enqueued MosaicSubmitJob"
    end
  rescue => e
    @video_gen&.fail!(e.message)
    Rails.logger.error "[VideoGenProcessJob] Failed: #{e.message}\n#{e.backtrace&.first(5)&.join("\n")}"
    raise
  end

  private

  def step_1_process_urls
    return if @video_gen.past_status?("processing_urls") && @video_gen.input_sources.any?

    @video_gen.transition_to!("processing_urls")
    VideoGenUrlProcessor.new(@video_gen, verbose: @verbose).process_urls!

    if @video_gen.input_media.reload.empty?
      raise "No video content found after URL processing"
    end
  end

  def step_2_transcribe
    return if @video_gen.past_status?("transcribing")

    @video_gen.transition_to!("transcribing")
    transcriber = VideoTranscriber.new(verbose: @verbose)

    transcribed = 0
    @video_gen.input_media.each do |media|
      # Skip media that already has timestamps or is YouTube (transcribed separately)
      next if media.transcript_segments.present?
      next if media.youtube?

      begin
        Timeout.timeout(TRANSCRIPTION_TIMEOUT) do
          transcriber.transcribe_with_timestamps(media)
          transcribed += 1
        end
      rescue Timeout::Error
        log "[VideoGenProcessJob] Transcription timeout for media ##{media.id}"
      rescue => e
        log "[VideoGenProcessJob] Transcription error for media ##{media.id}: #{e.message}"
      end
    end

    # Check that at least one media has a transcript (text or segments)
    has_transcript = @video_gen.input_media.reload.any? { |m| m.extracted_text.present? }
    unless has_transcript
      raise "No transcripts available after transcription step"
    end
  end

  def step_3_research
    return if @video_gen.past_status?("researching") && @video_gen.research_output.present?

    @video_gen.transition_to!("researching")
    VideoResearchService.new(@video_gen).research!
  end

  def step_4_script
    return if @video_gen.past_status?("scripting") && @video_gen.video_script.present?

    @video_gen.transition_to!("scripting")
    VideoScriptService.new(@video_gen).generate_script!
  end
end
