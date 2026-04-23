# Normalizes 6 different background run models into a unified interface
# for the admin Background Runs dashboard.
#
# Each inner subclass maps one model's fields to a common interface:
#   type_label, type_badge, status, status_badge,
#   progress_pct, progress_label, context_label,
#   duration_display, started_at, active?
#
class Admin::BackgroundRunPresenter
  attr_reader :run

  delegate :id, :created_at, to: :run

  def self.wrap(record)
    klass = case record
    when ProcessingRun then ForProcessingRun
    when DigestRun then ForDigestRun
    when GenericEmailRun then ForGenericEmailRun
    when EnrichmentRun
      case record.run_type
      when "voter_guide_import" then ForVoterGuideImportRun
      when "race_briefing" then ForRaceBriefingRun
      else ForEnrichmentRun
      end
    when CrawlRun then ForCrawlRun
    when VoiceLabRun then ForVoiceLabRun
    end
    klass&.new(record)
  end

  ACTIVE_STATUSES = %w[pending generating running discovering crawling sending ready_for_review].freeze
  FAILED_STATUSES = %w[failed timeout degraded].freeze

  STATUS_BADGES = {
    "complete" => "badge-success", "completed" => "badge-success", "sent" => "badge-success",
    "failed" => "badge-danger", "timeout" => "badge-warning", "degraded" => "badge-warning",
    "running" => "badge-info", "generating" => "badge-info", "sending" => "badge-info",
    "discovering" => "badge-info", "crawling" => "badge-info",
    "pending" => "badge-neutral",
    "ready_for_review" => "badge-purple"
  }.freeze

  def initialize(run)
    @run = run
  end

  def status
    run.status.to_s
  end

  def status_badge
    STATUS_BADGES[status] || "badge-neutral"
  end

  def active?
    ACTIVE_STATUSES.include?(status)
  end

  def status_category
    return :active if active?
    return :failed if FAILED_STATUSES.include?(status)
    :completed
  end

  # ── Subclass interface (defaults) ──

  def type_label = raise NotImplementedError
  def type_badge = "badge-neutral"
  def progress_pct = 0
  def progress_label = "-"
  def context_label = "-"
  def duration_display = nil
  def started_at = run.created_at

  private

  def format_seconds(seconds)
    if seconds >= 60
      "#{(seconds / 60).floor}m #{(seconds % 60).round}s"
    else
      "#{seconds.round(1)}s"
    end
  end

  # ════════════════════════════════════════════════════════════
  # Inner subclasses
  # ════════════════════════════════════════════════════════════

  class ForProcessingRun < self
    def type_label = "Post Gen"
    def type_badge = "badge-info"

    def progress_pct
      return 0 if run.work_items_total.to_i.zero?
      (run.work_items_success.to_f / run.work_items_total * 100).round
    end

    def progress_label
      return "-" if run.work_items_total.to_i.zero?
      "#{run.work_items_success}/#{run.work_items_total}"
    end

    def context_label
      if run.x_post
        "XPost ##{run.x_post_id}: #{run.x_post.text.to_s.truncate(40)}"
      elsif run.post
        "Post ##{run.post_id}: #{run.post.title.to_s.truncate(40)}"
      elsif run.user
        "Screening: #{run.user.name || run.user.email_address}"
      else
        "-"
      end
    end

    def duration_display
      return nil unless run.duration_ms
      format_seconds(run.duration_ms / 1000.0)
    end

    def started_at
      run.started_at || run.created_at
    end
  end

  class ForDigestRun < self
    def type_label = "Digest"
    def type_badge = "badge-purple"

    def progress_pct
      run.generation_progress.to_i
    end

    def progress_label
      return "-" if run.total_count.to_i.zero?
      "#{run.generated_count}/#{run.total_count}"
    end

    def context_label
      voice = run.writing_voice
      return "-" unless voice
      "#{voice.name} (#{run.frequency})"
    end

    def duration_display
      return nil unless run.generation_started_at
      end_time = run.generation_completed_at || Time.current
      format_seconds(end_time - run.generation_started_at)
    end

    def started_at
      run.generation_started_at || run.created_at
    end
  end

  class ForGenericEmailRun < self
    def type_label = "Generic Email"
    def type_badge = "badge-orange"

    def progress_pct
      run.generation_progress.to_i
    end

    def progress_label
      return "-" if run.total_count.to_i.zero?
      "#{run.generated_count}/#{run.total_count}"
    end

    def context_label
      if run.event
        "#{run.event.name.to_s.truncate(30)} (#{run.email_type.titleize})"
      else
        run.name.presence || run.email_type.titleize
      end
    end

    def duration_display
      return nil unless run.generation_started_at
      end_time = run.generation_completed_at || Time.current
      format_seconds(end_time - run.generation_started_at)
    end

    def started_at
      run.generation_started_at || run.created_at
    end
  end

  class ForEnrichmentRun < self
    def type_label = "Enrichment"
    def type_badge = "badge-green"

    def progress_pct
      run.generation_progress.to_i
    end

    def progress_label
      return "-" if run.total_count.to_i.zero?
      "#{run.generated_count}/#{run.total_count}"
    end

    def context_label
      election = run.election
      return "-" unless election
      election.name.to_s.truncate(40)
    end

    def duration_display
      return nil unless run.generation_started_at
      end_time = run.generation_completed_at || Time.current
      format_seconds(end_time - run.generation_started_at)
    end

    def started_at
      run.generation_started_at || run.created_at
    end
  end

  class ForCrawlRun < self
    def type_label = "Crawl"
    def type_badge = "badge-amber"

    def progress_pct
      run.progress_percentage
    end

    def progress_label
      return "-" if run.total_articles.to_i.zero?
      "#{run.processed_articles}/#{run.total_articles}"
    end

    def context_label
      pub = run.publication
      return "-" unless pub
      pub.name.to_s.truncate(40)
    end

    def duration_display
      run.duration_formatted
    end

    def started_at
      run.started_at || run.created_at
    end
  end

  class ForVoterGuideImportRun < self
    def type_label = "Voter Guide Import"
    def type_badge = "badge-amber"

    def progress_pct
      return 0 if run.total_count.to_i.zero?
      ((run.generated_count.to_i + run.skipped_count.to_i).to_f / run.total_count * 100).round
    end

    def progress_label
      results = run.results || {}
      imported = results["imported"].to_i
      unmatched = results["unmatched"].to_i
      errors = results["errors"]&.size || 0
      parts = ["#{imported} imported"]
      parts << "#{unmatched} unmatched" if unmatched > 0
      parts << "#{errors} errors" if errors > 0
      parts.join(", ")
    end

    def context_label
      election = run.election
      return "-" unless election
      election.name.to_s.truncate(40)
    end

    def duration_display
      return nil unless run.generation_started_at
      end_time = run.generation_completed_at || Time.current
      format_seconds(end_time - run.generation_started_at)
    end

    def started_at
      run.generation_started_at || run.created_at
    end
  end

  class ForRaceBriefingRun < self
    def type_label = "Race Briefing"
    def type_badge = "badge-purple"

    def progress_pct
      return 0 if run.total_count.to_i.zero?
      ((run.generated_count.to_i + run.skipped_count.to_i).to_f / run.total_count * 100).round
    end

    def progress_label
      results = run.results || {}
      generated = results["generated"].to_i
      skipped = results["skipped"].to_i
      errors = results["errors"]&.size || 0
      parts = ["#{generated} generated"]
      parts << "#{skipped} skipped" if skipped > 0
      parts << "#{errors} errors" if errors > 0
      parts.join(", ")
    end

    def context_label
      election = run.election
      return "-" unless election
      election.name.to_s.truncate(40)
    end

    def duration_display
      return nil unless run.generation_started_at
      end_time = run.generation_completed_at || Time.current
      format_seconds(end_time - run.generation_started_at)
    end

    def started_at
      run.generation_started_at || run.created_at
    end
  end

  class ForVoiceLabRun < self
    def type_label = "Voice Lab"
    def type_badge = "badge-neutral"

    def progress_pct
      return 100 if run.status == "completed"
      return 0 if run.status.in?(%w[pending failed])
      50 # indeterminate — VoiceLabRun doesn't track granular progress
    end

    def progress_label
      "#{run.run_type}/#{run.channel || run.eval_suite || '-'}"
    end

    def context_label
      voice = run.writing_voice
      return "-" unless voice
      "#{voice.name} (#{run.model_tier})"
    end

    def duration_display
      secs = run.duration_seconds
      return nil unless secs
      format_seconds(secs)
    end

    def started_at
      run.started_at || run.created_at
    end
  end
end
