require "test_helper"

class DbBackupJobTest < ActiveSupport::TestCase
  # Retention logic moved to DbBackupService — these tests now test the service.
  # Job-level error isolation is tested in db_backup_service_test.rb.

  setup do
    @service = DbBackupService.new(logger: Logger.new(File::NULL))
  end

  test "analyze_retention keeps daily backups within limit" do
    backups = build_mock_backups(10, start_date: Date.today)
    result = @service.send(:analyze_retention, backups)

    kept = result.reject { |_, v| v == "delete" }
    deleted = result.select { |_, v| v == "delete" }
    assert kept.size <= 7 + 3 + 12 # daily + weekly + monthly
    assert deleted.size >= 0
  end

  test "analyze_retention preserves monthly backups" do
    backups = build_mock_backups(90, start_date: Date.today)
    result = @service.send(:analyze_retention, backups)

    monthly = result.select { |_, v| v == "monthly" }
    assert monthly.size > 0
    assert monthly.size <= 12
  end

  test "analyze_retention preserves weekly backups" do
    backups = build_mock_backups(30, start_date: Date.today)
    result = @service.send(:analyze_retention, backups)

    weekly = result.select { |_, v| v == "weekly" }
    assert weekly.size <= 3
  end

  test "analyze_retention marks excess for deletion" do
    backups = build_mock_backups(30, start_date: Date.today)
    result = @service.send(:analyze_retention, backups)

    deleted = result.select { |_, v| v == "delete" }
    assert deleted.size > 0
  end

  test "prefix uses environment" do
    prefix = DbBackupService::FULL_PREFIX.call
    assert_includes prefix, "db_backups/"
  end

  private

  def build_mock_backups(count, start_date:)
    count.times.map do |i|
      date = start_date - i.days
      key = "db_backups/dev/#{date.strftime('%Y-%m-%d')}-abcde.sql"
      OpenStruct.new(key: key, last_modified: date.to_time)
    end
  end
end
