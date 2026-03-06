class Admin::StuckJobsController < Admin::BaseController
  # Model whitelist — NEVER use constantize on user input
  MONITORED_MODELS = {
    "post" => {
      model: "Post", status: :generation_status, started: :async_job_started_at,
      active: %w[generating reingesting fact_checking comparing_versions
                 step_1_urls step_2_discovery step_3_parallel_io step_4_generation
                 phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check],
      path: ->(r) { "/admin/posts/#{r.id}/edit" },
      name: ->(r) { r.title&.truncate(60) || "Post ##{r.id}" }
    },
    "story" => {
      model: "Story", status: :generation_status, started: :generation_started_at,
      active: %w[generating],
      path: ->(r) { "/admin/stories/#{r.id}" },
      name: ->(r) { r.title&.truncate(60) || "Story ##{r.id}" }
    },
    "x_thread" => {
      model: "XThread", status: :generation_status, started: :generation_started_at,
      active: %w[generating],
      path: ->(r) { "/admin/x_threads/#{r.id}" },
      name: ->(r) { "Thread ##{r.id}" }
    },
    "event_ysm" => {
      model: "Event", status: :you_should_meet_status, started: :generation_started_at,
      active: %w[generating validating],
      path: ->(r) { "/admin/events/#{r.id}/you_should_meet" },
      name: ->(r) { r.name }
    },
    "election" => {
      model: "Election", status: :enrichment_status, started: :enrichment_started_at,
      active: %w[generating],
      path: ->(r) { "/admin/elections/#{r.id}" },
      name: ->(r) { r.name }
    },
    "channel" => {
      model: "Channel", status: :summary_generation_status, started: :summary_generation_started_at,
      active: %w[generating],
      path: ->(r) { "/admin/channels/#{r.id}/edit" },
      name: ->(r) { r.display_name }
    },
    "content_media" => {
      model: "ContentMedia", status: :analysis_status, started: :analysis_started_at,
      active: %w[analyzing reprocessing],
      path: ->(r) { "/admin/content_media/#{r.id}" },
      name: ->(r) { "Media ##{r.id}" },
      unscoped: true
    }
  }.freeze

  def index
    @stuck_items = MONITORED_MODELS.flat_map do |key, config|
      klass = config[:model].constantize
      scope = config[:unscoped] ? klass.unscoped.where(deleted_at: nil) : klass
      scope.where(config[:status] => config[:active]).map do |record|
        started = record.send(config[:started])
        {
          model_key: key,
          model_name: config[:model],
          record_id: record.id,
          name: config[:name].call(record),
          status: record.send(config[:status]),
          started_at: started,
          elapsed: started ? Time.current - started : nil,
          path: config[:path].call(record)
        }
      end
    end.sort_by { |i| i[:started_at] || Time.current }
  end

  def clear
    config = MONITORED_MODELS[params[:model_key]]
    return head :not_found unless config

    klass = config[:model].constantize
    scope = config[:unscoped] ? klass.unscoped : klass
    updated = scope.where(id: params[:id], config[:status] => config[:active])
                   .update_all(config[:status] => "failed")

    if updated > 0
      redirect_to admin_stuck_jobs_path, notice: "Marked #{config[:model]}##{params[:id]} as failed."
    else
      redirect_to admin_stuck_jobs_path, alert: "#{config[:model]}##{params[:id]} is no longer in an active state."
    end
  end
end
