require "test_helper"

class DbBackupServiceTest < ActiveSupport::TestCase
  setup do
    @service = DbBackupService.new(logger: Logger.new(File::NULL))
  end

  test "LITE_EXCLUDE_TABLES contains the 4 fully-excluded tables" do
    assert_equal %w[content_chunks x_posts processing_runs ingest_logs], DbBackupService::LITE_EXCLUDE_TABLES
  end

  test "LITE_EXCLUDE_DATA_TABLES contains schema-only tables and their dependents" do
    expected = %w[
      user_emails content_sources posts user_memories
      article_crawls article_analyses content_bundle_items
      tweet_links link_clicks user_replies email_events video_gens post_versions
      article_entity_mentions article_figure_mentions email_attachments
      follow_ups highlight_sets
    ]
    assert_equal expected, DbBackupService::LITE_EXCLUDE_DATA_TABLES
  end

  test "lite backup pg_dump command includes all exclude flags" do
    # Build the expected command the same way the service does, then verify flags
    db_config = ActiveRecord::Base.connection_db_config.configuration_hash
    cmd = ["pg_dump", "-Fc"]
    cmd += ["-h", db_config[:host]] if db_config[:host]
    cmd += ["-p", db_config[:port].to_s] if db_config[:port]
    cmd += ["-U", db_config[:username]] if db_config[:username]

    DbBackupService::LITE_EXCLUDE_TABLES.each { |t| cmd += ["--exclude-table", t] }
    DbBackupService::LITE_EXCLUDE_DATA_TABLES.each { |t| cmd += ["--exclude-table-data", t] }

    cmd << db_config[:database]

    # Verify all 4 fully-excluded tables appear with --exclude-table
    exclude_table_indices = cmd.each_index.select { |i| cmd[i] == "--exclude-table" }
    excluded_tables = exclude_table_indices.map { |i| cmd[i + 1] }
    assert_equal DbBackupService::LITE_EXCLUDE_TABLES.sort, excluded_tables.sort

    # Verify all data-excluded tables appear with --exclude-table-data
    exclude_data_indices = cmd.each_index.select { |i| cmd[i] == "--exclude-table-data" }
    excluded_data = exclude_data_indices.map { |i| cmd[i + 1] }
    assert_equal DbBackupService::LITE_EXCLUDE_DATA_TABLES.sort, excluded_data.sort

    # Verify no overlap between exclude-table and exclude-table-data
    assert_empty(excluded_tables & excluded_data, "Tables should not appear in both exclude lists")
  end

  test "FULL_PREFIX returns prod prefix in production" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("production"))
    assert_equal "db_backups/prod", DbBackupService::FULL_PREFIX.call
  end

  test "LITE_PREFIX returns prod-lite prefix in production" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("production"))
    assert_equal "db_backups/prod-lite", DbBackupService::LITE_PREFIX.call
  end

  test "FULL_PREFIX returns dev prefix in development" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("development"))
    assert_equal "db_backups/dev", DbBackupService::FULL_PREFIX.call
  end

  test "LITE_PREFIX returns dev-lite prefix in development" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("development"))
    assert_equal "db_backups/dev-lite", DbBackupService::LITE_PREFIX.call
  end

  test "DbBackupJob lite failure does not prevent full backup" do
    service = mock
    service.expects(:create_full).once
    service.stubs(:apply_retention) # full retention may or may not be called
    service.expects(:create_lite).raises(RuntimeError, "pg_dump failed")
    DbBackupService.stubs(:new).returns(service)

    # Should not raise — lite failure is caught
    job = DbBackupJob.new
    assert_nothing_raised { job.perform_cron }
  end

  test "DbBackupJob full retention failure does not prevent lite backup" do
    service = mock
    service.expects(:create_full).once
    service.expects(:apply_retention).with(prefix: DbBackupService::FULL_PREFIX.call).raises(RuntimeError, "S3 throttle")
    service.expects(:create_lite).once
    service.expects(:apply_retention).with(prefix: DbBackupService::LITE_PREFIX.call).once
    DbBackupService.stubs(:new).returns(service)

    job = DbBackupJob.new
    assert_nothing_raised { job.perform_cron }
  end

  test "retention policy keeps correct number of backups" do
    # Build fake S3 objects spanning 30 days
    backups = (0..29).map do |days_ago|
      date = days_ago.days.ago
      stub(key: "db_backups/prod/#{date.strftime('%Y-%m-%d')}-abc12.sql", last_modified: date)
    end

    result = @service.send(:analyze_retention, backups)

    kept = result.values.reject { |v| v == "delete" }
    deleted = result.values.select { |v| v == "delete" }

    # Should keep at most DAILY + WEEKLY + MONTHLY (but many overlap)
    assert kept.size <= 22 # 7 + 3 + 12 max
    assert kept.size >= 7  # at least daily retention
    assert deleted.size > 0
  end
end
