require "test_helper"

class Admin::BackgroundRunPresenterTest < ActiveSupport::TestCase
  # ── Factory dispatch ──

  test "wrap returns correct subclass for ProcessingRun" do
    run = ProcessingRun.new(job_id: SecureRandom.uuid, status: "running", started_at: Time.current)
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForProcessingRun, presenter
  end

  test "wrap returns correct subclass for DigestRun" do
    run = DigestRun.new(status: "pending", frequency: "daily", audience: "all")
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForDigestRun, presenter
  end

  test "wrap returns correct subclass for GenericEmailRun" do
    run = GenericEmailRun.new(status: "pending", email_type: "initial_invite", event: events(:launch_party))
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForGenericEmailRun, presenter
  end

  test "wrap returns correct subclass for EnrichmentRun" do
    run = EnrichmentRun.new(status: "pending", election: elections(:november_2024))
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForEnrichmentRun, presenter
  end

  test "wrap returns correct subclass for CrawlRun" do
    run = CrawlRun.new(status: :pending, publication: publications(:growsf_pub))
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForCrawlRun, presenter
  end

  test "wrap returns correct subclass for VoiceLabRun" do
    run = VoiceLabRun.new(status: "pending", run_type: "sample", model_tier: "fast",
                          user: users(:admin_user), writing_voice: writing_voices(:garry_voice))
    presenter = Admin::BackgroundRunPresenter.wrap(run)
    assert_kind_of Admin::BackgroundRunPresenter::ForVoiceLabRun, presenter
  end

  test "wrap returns nil for unknown model" do
    assert_nil Admin::BackgroundRunPresenter.wrap("not a model")
  end

  # ── Type labels ──

  test "each subclass returns correct type_label" do
    assert_equal "Post Gen", build_presenter(ProcessingRun).type_label
    assert_equal "Digest", build_presenter(DigestRun).type_label
    assert_equal "Generic Email", build_presenter(GenericEmailRun).type_label
    assert_equal "Enrichment", build_presenter(EnrichmentRun).type_label
    assert_equal "Crawl", build_presenter(CrawlRun).type_label
    assert_equal "Voice Lab", build_presenter(VoiceLabRun).type_label
  end

  # ── Status normalization ──

  test "status_badge returns correct CSS class" do
    presenter = build_presenter(ProcessingRun, status: "complete")
    assert_equal "badge-success", presenter.status_badge

    presenter = build_presenter(ProcessingRun, status: "failed")
    assert_equal "badge-danger", presenter.status_badge

    presenter = build_presenter(ProcessingRun, status: "running")
    assert_equal "badge-info", presenter.status_badge

    presenter = build_presenter(DigestRun, status: "ready_for_review")
    assert_equal "badge-purple", presenter.status_badge

    presenter = build_presenter(ProcessingRun, status: "timeout")
    assert_equal "badge-warning", presenter.status_badge
  end

  # ── Active? ──

  test "active? returns true for running states" do
    assert build_presenter(ProcessingRun, status: "running").active?
    assert build_presenter(DigestRun, status: "generating").active?
    assert build_presenter(DigestRun, status: "pending").active?
    assert build_presenter(CrawlRun, status: :crawling).active?
  end

  test "active? returns false for completed/failed states" do
    refute build_presenter(ProcessingRun, status: "complete").active?
    refute build_presenter(ProcessingRun, status: "failed").active?
    refute build_presenter(DigestRun, status: "sent").active?
  end

  # ── Progress ──

  test "ProcessingRun progress_pct handles zero total" do
    presenter = build_presenter(ProcessingRun, work_items_total: 0, work_items_success: 0)
    assert_equal 0, presenter.progress_pct
    assert_equal "-", presenter.progress_label
  end

  test "ProcessingRun progress_pct calculates correctly" do
    presenter = build_presenter(ProcessingRun, work_items_total: 10, work_items_success: 7)
    assert_equal 70, presenter.progress_pct
    assert_equal "7/10", presenter.progress_label
  end

  test "BatchRunLifecycle progress delegates correctly" do
    presenter = build_presenter(DigestRun, total_count: 20, generated_count: 10, skipped_count: 0)
    assert_equal 50, presenter.progress_pct
    assert_equal "10/20", presenter.progress_label
  end

  test "CrawlRun progress delegates to progress_percentage" do
    presenter = build_presenter(CrawlRun, total_articles: 100, processed_articles: 75)
    assert_equal 75, presenter.progress_pct
    assert_equal "75/100", presenter.progress_label
  end

  # ── Context label ──

  test "context_label returns dash when association is nil" do
    presenter = build_presenter(DigestRun, writing_voice: nil)
    assert_equal "-", presenter.context_label

    # GenericEmailRun without an event falls back to its admin name (or
    # email_type titleized) — never "-".
    presenter = build_presenter(GenericEmailRun, event: nil, name: "Standalone blast")
    assert_equal "Standalone blast", presenter.context_label

    presenter = build_presenter(EnrichmentRun, election: nil)
    assert_equal "-", presenter.context_label

    presenter = build_presenter(CrawlRun, publication: nil)
    assert_equal "-", presenter.context_label
  end

  # ── Duration ──

  test "duration_display returns nil when timestamps are nil" do
    presenter = build_presenter(ProcessingRun, duration_ms: nil)
    assert_nil presenter.duration_display

    presenter = build_presenter(DigestRun, generation_started_at: nil)
    assert_nil presenter.duration_display
  end

  test "ProcessingRun duration_display formats milliseconds" do
    presenter = build_presenter(ProcessingRun, duration_ms: 12300)
    assert_equal "12.3s", presenter.duration_display

    presenter = build_presenter(ProcessingRun, duration_ms: 125000)
    assert_equal "2m 5s", presenter.duration_display
  end

  # ── Started at fallback ──

  test "started_at falls back to created_at" do
    now = Time.current.change(usec: 0)
    presenter = build_presenter(ProcessingRun, started_at: nil, created_at: now)
    assert_equal now, presenter.started_at

    presenter = build_presenter(DigestRun, generation_started_at: nil, created_at: now)
    assert_equal now, presenter.started_at
  end

  private

  def build_presenter(model_class, **attrs)
    defaults = case model_class.name
    when "ProcessingRun"
      { job_id: SecureRandom.uuid, status: "running", started_at: Time.current,
        work_items_total: 0, work_items_success: 0, work_items_failed: 0, created_at: Time.current }
    when "DigestRun"
      { status: "pending", frequency: "daily", audience: "all",
        total_count: 0, generated_count: 0, skipped_count: 0, approved_count: 0, sent_count: 0, created_at: Time.current }
    when "GenericEmailRun"
      { status: "pending", email_type: "initial_invite",
        event: events(:launch_party),
        audience_filter: { "audience_choice" => "event_invite_list" },
        total_count: 0, generated_count: 0, skipped_count: 0, approved_count: 0, sent_count: 0, created_at: Time.current }
    when "EnrichmentRun"
      { status: "pending", election: elections(:november_2024),
        total_count: 0, generated_count: 0, skipped_count: 0, approved_count: 0, sent_count: 0, created_at: Time.current }
    when "CrawlRun"
      { status: :pending, publication: publications(:growsf_pub),
        total_articles: 0, processed_articles: 0, successful_articles: 0, failed_articles: 0, skipped_articles: 0, created_at: Time.current }
    when "VoiceLabRun"
      { status: "pending", run_type: "sample", model_tier: "fast", channel: "post",
        user: users(:admin_user), writing_voice: writing_voices(:garry_voice), created_at: Time.current }
    end

    run = model_class.new(defaults.merge(attrs))
    Admin::BackgroundRunPresenter.wrap(run)
  end
end
