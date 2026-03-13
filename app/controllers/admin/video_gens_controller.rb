# frozen_string_literal: true

class Admin::VideoGensController < Admin::BaseController
  before_action :set_video_gen, only: [
    :show, :approve, :reject, :retry, :resubmit_mosaic, :generation_status,
    :update_script, :submit_to_mosaic, :post_to_x
  ]

  def index
    video_gens = VideoGen.order(created_at: :desc).includes(:created_by, :output_sources)
    video_gens = video_gens.where(status: params[:status]) if params[:status].present?
    @pagy, @video_gens = pagy(video_gens, limit: 20)
  end

  def new
    @video_gen = VideoGen.new
  end

  def create
    @video_gen = VideoGen.new(video_gen_params.merge(created_by: current_user))

    if @video_gen.save
      @video_gen.extract_urls!
      VideoGenProcessJob.perform_later(@video_gen.id)
      redirect_to admin_video_gen_path(@video_gen), notice: "Video generation started."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def show
  end

  def approve
    @video_gen.approve!(current_user)
    redirect_back fallback_location: admin_video_gen_path(@video_gen), notice: "Approved."
  end

  def reject
    @video_gen.reject!(current_user)
    redirect_back fallback_location: admin_video_gen_path(@video_gen), notice: "Rejected."
  end

  def retry
    unless @video_gen.retryable?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "Not retryable."
      return
    end

    @video_gen.update!(status: "pending", last_error: nil)
    VideoGenProcessJob.perform_later(@video_gen.id)
    redirect_to admin_video_gen_path(@video_gen), notice: "Retrying..."
  end

  def update_script
    unless @video_gen.awaiting_review?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "Not in review state."
      return
    end

    script = @video_gen.video_script || {}
    script["num_clips"] = params[:num_clips].to_i.clamp(1, 10) if params[:num_clips].present?
    script["target_duration"] = params[:target_duration].to_i.clamp(15, 300) if params[:target_duration].present?

    @video_gen.update!(
      script_prompt: params[:script_prompt].presence || @video_gen.script_prompt,
      video_script: script
    )
    redirect_to admin_video_gen_path(@video_gen), notice: "Script updated."
  end

  def submit_to_mosaic
    unless @video_gen.awaiting_review?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "Not in review state."
      return
    end

    # Apply any pending edits before submission
    if params[:script_prompt].present?
      script = @video_gen.video_script || {}
      script["num_clips"] = params[:num_clips].to_i.clamp(1, 10) if params[:num_clips].present?
      script["target_duration"] = params[:target_duration].to_i.clamp(15, 300) if params[:target_duration].present?
      @video_gen.update!(script_prompt: params[:script_prompt], video_script: script)
    end

    @video_gen.transition_to!("mosaic_queued")
    MosaicSubmitJob.perform_later(@video_gen.id)
    redirect_to admin_video_gen_path(@video_gen), notice: "Submitted to Mosaic."
  end

  def post_to_x
    unless @video_gen.post_id.present?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "No linked post. Link a post first."
      return
    end

    clips = @video_gen.output_media.to_a
    if clips.empty?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "No output clips."
      return
    end

    # Build one tweet per clip, first tweet gets descriptive text
    tweets = clips.each_with_index.map do |clip, idx|
      tweet = {
        "position" => idx,
        "text" => idx == 0 ? @video_gen.topic.to_s.truncate(280) : "",
        "media_content_media_ids" => [clip.id]
      }
      tweet
    end

    x_thread = XThread.create!(
      post_id: @video_gen.post_id,
      created_by: current_user,
      tweets: tweets,
      posting_mode: "manual",
      generation_status: "generated",
      status: "draft"
    )

    redirect_to admin_x_thread_path(x_thread), notice: "Draft X thread created with #{clips.size} clip(s)."
  end

  def resubmit_mosaic
    unless @video_gen.video_script.present?
      redirect_back fallback_location: admin_video_gen_path(@video_gen), alert: "No script to submit."
      return
    end

    @video_gen.transaction do
      @video_gen.video_gen_sources.where(role: "output").destroy_all
      @video_gen.update!(status: "scripting", mosaic_run_id: nil, mosaic_metadata: {})
    end
    MosaicSubmitJob.perform_later(@video_gen.id)
    redirect_to admin_video_gen_path(@video_gen), notice: "Resubmitting to Mosaic..."
  end

  # JSON polling endpoint for Stimulus controller
  def generation_status
    render json: {
      status: @video_gen.status,
      review_status: @video_gen.review_status,
      progress: @video_gen.mosaic_metadata&.dig("progress"),
      last_error: @video_gen.last_error,
      async_job_started_at: @video_gen.async_job_started_at
    }
  end

  private

  def set_video_gen
    @video_gen = VideoGen
      .includes(input_sources: { content_media: { file_attachment: :blob } })
      .includes(output_sources: { content_media: { file_attachment: :blob } })
      .find(params[:id])
  end

  def video_gen_params
    params.require(:video_gen).permit(:instructions, :use_rough_cut, :use_captions, :post_id)
  end
end
