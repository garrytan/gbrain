require "test_helper"

class IngestLogTest < ActiveSupport::TestCase
  # ─── self.log ───────────────────────────────────────────────

  test "log creates a record with level and message" do
    log = IngestLog.log(level: "info", message: "Test message")
    assert log.persisted?
    assert_equal "info", log.level
    assert_equal "Test message", log.message
  end

  test "log truncates message to 10k chars" do
    long_msg = "x" * 15_000
    log = IngestLog.log(level: "info", message: long_msg)
    assert log.message.length <= 10_000
  end

  test "log stores step and job_id" do
    log = IngestLog.log(level: "info", message: "step test", step: "crawl", job_id: "job-123")
    assert_equal "crawl", log.step
    assert_equal "job-123", log.job_id
  end

  test "log stores thread_id" do
    log = IngestLog.log(level: "info", message: "thread test")
    assert_equal Thread.current.object_id.to_s, log.thread_id
  end

  test "log is fault tolerant — swallows exceptions" do
    # Stub create! to raise, simulating DB failure
    IngestLog.stubs(:create!).raises(ActiveRecord::StatementInvalid, "PG::ConnectionBad")

    result = IngestLog.log(level: "info", message: "should not crash")
    assert_nil result
  end

  # ─── readonly? ──────────────────────────────────────────────

  test "readonly after persist prevents updates" do
    log = IngestLog.log(level: "info", message: "immutable")
    assert log.readonly?
    assert_raises(ActiveRecord::ReadOnlyRecord) do
      log.update!(message: "changed")
    end
  end

  test "new records are not readonly" do
    log = IngestLog.new(level: "info", message: "new")
    refute log.readonly?
  end

  # ─── Convenience methods ────────────────────────────────────

  test "info creates log with info level" do
    log = IngestLog.info("info message")
    assert_equal "info", log.level
    assert_equal "info message", log.message
  end

  test "warn creates log with warn level" do
    log = IngestLog.warn("warn message")
    assert_equal "warn", log.level
  end

  test "error creates log with error level" do
    log = IngestLog.error("error message")
    assert_equal "error", log.level
  end

  # ─── cleanup_old_logs! ──────────────────────────────────────

  test "cleanup_old_logs! deletes logs older than specified days" do
    old_log = IngestLog.log(level: "info", message: "old")
    # Use where().update_all to bypass readonly? protection
    IngestLog.where(id: old_log.id).update_all(created_at: 31.days.ago)
    new_log = IngestLog.log(level: "info", message: "new")

    deleted = IngestLog.cleanup_old_logs!(days: 30)
    assert deleted >= 1
    assert_nil IngestLog.find_by(id: old_log.id)
    assert_not_nil IngestLog.find_by(id: new_log.id)
  end

  test "cleanup_old_logs! returns count of deleted records" do
    3.times do |i|
      log = IngestLog.log(level: "info", message: "old #{i}")
      IngestLog.where(id: log.id).update_all(created_at: 60.days.ago)
    end

    deleted = IngestLog.cleanup_old_logs!(days: 30)
    assert deleted >= 3
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "errors scope returns only error level" do
    IngestLog.log(level: "error", message: "bad")
    IngestLog.log(level: "info", message: "ok")

    errors = IngestLog.errors
    assert errors.all? { |l| l.level == "error" }
  end

  test "warnings scope returns only warn level" do
    IngestLog.log(level: "warn", message: "careful")

    warnings = IngestLog.warnings
    assert warnings.all? { |l| l.level == "warn" }
  end

  test "for_job scope filters by job_id" do
    IngestLog.log(level: "info", message: "job a", job_id: "j-1")
    IngestLog.log(level: "info", message: "job b", job_id: "j-2")

    results = IngestLog.for_job("j-1")
    assert results.all? { |l| l.job_id == "j-1" }
  end
end
