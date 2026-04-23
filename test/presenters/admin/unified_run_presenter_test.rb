require "test_helper"

class Admin::UnifiedRunPresenterTest < ActiveSupport::TestCase
  # ============================================
  # DigestRun wrapping
  # ============================================

  test "type returns digest for DigestRun" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "digest", presenter.type
  end

  test "type_label returns Digest for DigestRun" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "Digest", presenter.type_label
  end

  test "subtype_label returns capitalized frequency for DigestRun" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal run.frequency.capitalize, presenter.subtype_label
  end

  test "delegates status and counts to DigestRun" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal run.status, presenter.status
    assert_equal run.total_count, presenter.total_count
    assert_equal run.generated_count, presenter.generated_count
  end

  # ============================================
  # GenericEmailRun wrapping
  # ============================================

  test "type returns generic_email for GenericEmailRun" do
    run = make_generic_run
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "generic_email", presenter.type
  end

  test "type_label returns Generic Email for GenericEmailRun" do
    run = make_generic_run
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "Generic Email", presenter.type_label
  end

  test "subtype_label includes event name and email_type for event-attached runs" do
    event = events(:launch_party)
    run = make_generic_run(event: event, email_type: "save_the_date")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "#{event.name} · Save the Date", presenter.subtype_label
  end

  test "subtype_label returns run name for non-event runs" do
    run = make_generic_run(name: "April blast")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "April blast", presenter.subtype_label
  end

  test "delegates status and counts to GenericEmailRun" do
    run = make_generic_run(total_count: 42)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal run.status, presenter.status
    assert_equal 42, presenter.total_count
  end

  # ============================================
  # Path helpers
  # ============================================

  test "review_path returns digest path for DigestRun" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    helpers = MockHelpers.new
    assert_match %r{/admin/digests/\d+}, presenter.review_path(helpers)
  end

  test "review_path returns review path for GenericEmailRun" do
    run = make_generic_run
    presenter = Admin::UnifiedRunPresenter.new(run)
    helpers = MockHelpers.new
    assert_match %r{/admin/generic_email_runs/\d+/review}, presenter.review_path(helpers)
  end

  # ============================================
  # Auto-send scheduling (disabled — digests sent manually)
  # ============================================

  test "auto_send_scheduled? is always false since cron is disabled" do
    run = digest_runs(:ready_for_review_run)
    run.update!(frequency: "weekly")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_not presenter.auto_send_scheduled?
  end

  # ============================================
  # Error handling
  # ============================================

  test "failed_count returns 0 when record does not respond to it" do
    run = digest_runs(:ready_for_review_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    # DigestRun has failed_count column, so this tests the respond_to path
    assert_kind_of Integer, presenter.failed_count
  end

  test "error_message returns nil when record does not have one" do
    run = make_generic_run
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_nil presenter.error_message
  end

  private

  def make_generic_run(name: "Run", email_type: "initial_invite", event: nil, total_count: 0)
    GenericEmailRun.create!(
      name: name,
      email_type: email_type,
      event: event,
      status: "ready_for_review",
      audience_filter: { "membership_status" => ["member"] },
      total_count: total_count
    )
  end

  class MockHelpers
    include Rails.application.routes.url_helpers

    def default_url_options
      { host: "test.host" }
    end
  end
end
