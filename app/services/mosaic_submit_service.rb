# frozen_string_literal: true

# Submits a VideoGen to Mosaic for processing.
#
# SAFETY: Stores mosaic_run_id BEFORE the API call (optimistic write)
# to prevent race where webhook arrives before run_id is stored.
# On failure: clears mosaic_run_id and re-raises.
#
class MosaicSubmitService
  include VerboseLogging

  attr_reader :video_gen, :verbose

  def initialize(video_gen, verbose: false)
    @video_gen = video_gen
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def submit!
    log "[MosaicSubmitService].submit! - VideoGen ##{video_gen.id}"

    # Dedup guard: skip if already submitted (non-placeholder run_id)
    if video_gen.mosaic_run_id.present? && !video_gen.mosaic_run_id.start_with?("pending_")
      log "[MosaicSubmitService] - already submitted (run_id=#{video_gen.mosaic_run_id}), skipping"
      return video_gen.mosaic_run_id
    end

    # Credits check: hard gate — must verify credits before submission
    api = MosaicApiService.new
    credits = api.get_credits
    available = credits["remaining"] || credits["credits_remaining"] || 0
    log "[MosaicSubmitService] Mosaic credits available: #{available}"
    if available <= 0
      raise MosaicApiService::MosaicClientError, "Insufficient Mosaic credits (#{available} remaining)"
    end

    video_urls = collect_video_urls
    raise "No video URLs to submit" if video_urls.empty?

    agent_id = mosaic_config(:default_agent_id)
    callback_url = build_callback_url

    update_params = build_update_params
    ignore_nodes = build_ignore_nodes

    # SAFETY: Generate a placeholder run_id and store it BEFORE the API call.
    # This prevents a race where Mosaic's webhook arrives before we store the run_id.
    placeholder_run_id = "pending_#{SecureRandom.hex(8)}"
    video_gen.update!(mosaic_agent_id: agent_id, mosaic_run_id: placeholder_run_id)

    begin
      result = api.run_agent(
        agent_id: agent_id,
        video_urls: video_urls,
        callback_url: callback_url,
        update_params: update_params,
        ignore_nodes: ignore_nodes
      )

      run_id = result["run_id"]
      raise "Mosaic API returned no run_id in response: #{result.inspect}" unless run_id.present?

      video_gen.update!(mosaic_run_id: run_id)
      video_gen.transition_to!("mosaic_queued")

      log "[MosaicSubmitService].submit! - submitted, run_id=#{run_id}"

      # Enqueue defensive poll job (fires if webhook doesn't arrive)
      MosaicPollStatusJob.set(wait: 5.minutes).perform_later(video_gen.id)

      run_id
    rescue => e
      # Clear the placeholder run_id on failure
      video_gen.update!(mosaic_run_id: nil)
      raise
    end
  end

  private

  def collect_video_urls
    video_gen.input_media.filter_map do |media|
      if media.youtube?
        # Pass original YouTube URL — Mosaic handles natively
        media.original_url.presence || "https://www.youtube.com/watch?v=#{media.source_id}"
      elsif media.file.attached?
        # S3/CDN URL for yt-dlp-downloaded videos
        media.public_url
      end
    end
  end

  def build_callback_url
    base = AppConstants.mosaic[:webhook_base_url].presence || AppConstants.site_base_url
    "#{base}/webhooks/mosaic"
  end

  def build_update_params
    script = video_gen.video_script || {}
    params = {}

    # Clips tile (always runs)
    clips_node_id = mosaic_config(:clips_node_id)
    if clips_node_id
      params[clips_node_id] = {
        prompt: video_gen.script_prompt,
        num_clips: script["num_clips"] || script[:num_clips] || 3,
        target_duration: script["target_duration"] || script[:target_duration] || 60
      }.compact
    end

    # Rough Cut tile (only if enabled)
    if video_gen.use_rough_cut
      rough_cut_node_id = mosaic_config(:rough_cut_node_id)
      if rough_cut_node_id
        params[rough_cut_node_id] = {
          prompt: script["rough_cut_prompt"] || script[:rough_cut_prompt] || video_gen.script_prompt,
          model_tier: "pro"
        }.compact
      end
    end

    # Captions tile (only if enabled)
    if video_gen.use_captions
      captions_node_id = mosaic_config(:captions_node_id)
      params[captions_node_id] = {} if captions_node_id
    end

    params
  end

  def build_ignore_nodes
    nodes = []
    nodes << mosaic_config(:rough_cut_node_id) unless video_gen.use_rough_cut
    nodes << mosaic_config(:captions_node_id) unless video_gen.use_captions
    nodes << mosaic_config(:destination_node_id) # Always skip social posting
    nodes.compact
  end

  def mosaic_config(key)
    AppConstants.mosaic[key]
  end
end
