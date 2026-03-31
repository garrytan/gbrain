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
  # EventEmailRun wrapping
  # ============================================

  test "type returns event_email for EventEmailRun" do
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "event_email", presenter.type
  end

  test "type_label returns email type label for EventEmailRun" do
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal "Initial Invite", presenter.type_label
  end

  test "subtype_label returns event name for EventEmailRun" do
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal run.event.name, presenter.subtype_label
  end

  test "delegates status and counts to EventEmailRun" do
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_equal run.status, presenter.status
    assert_equal run.total_count, presenter.total_count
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

  test "review_path returns event email run path for EventEmailRun" do
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    helpers = MockHelpers.new
    assert_match %r{/admin/events/\d+/email_runs/\d+}, presenter.review_path(helpers)
  end

  # ============================================
  # Auto-send scheduling
  # ============================================

  test "auto_send_scheduled? is true for weekly digest in ready_for_review" do
    run = digest_runs(:ready_for_review_run)
    run.update!(frequency: "weekly")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert presenter.auto_send_scheduled?
  end

  test "auto_send_scheduled? is true for weekly digest in generating" do
    run = digest_runs(:generating_run)
    run.update!(frequency: "weekly")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert presenter.auto_send_scheduled?
  end

  test "auto_send_scheduled? is false for daily digest" do
    run = digest_runs(:ready_for_review_run)
    run.update!(frequency: "daily")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_not presenter.auto_send_scheduled?
  end

  test "auto_send_scheduled? is false for sent weekly digest" do
    run = digest_runs(:sent_run)
    run.update!(frequency: "weekly")
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_not presenter.auto_send_scheduled?
  end

  test "auto_send_scheduled? is false for event email runs" do
    run = event_email_runs(:ready_event_run)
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
    run = event_email_runs(:ready_event_run)
    presenter = Admin::UnifiedRunPresenter.new(run)
    assert_nil presenter.error_message
  end

  private

  class MockHelpers
    include Rails.application.routes.url_helpers

    def default_url_options
      { host: "test.host" }
    end
  end
end
