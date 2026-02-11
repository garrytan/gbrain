class DbBackupJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "db-backup-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    require "aws-sdk-s3"

    Rails.logger.info "[DbBackupJob] Starting database backup..."

    date_str = Time.current.strftime("%Y-%m-%d")
    random_suffix = SecureRandom.alphanumeric(5).downcase
    filename = "#{date_str}-#{random_suffix}.sql"
    local_path = Rails.root.join("tmp", filename)

    # Get database config
    db_config = ActiveRecord::Base.connection_db_config.configuration_hash
    database = db_config[:database]
    host = db_config[:host]
    port = db_config[:port]
    username = db_config[:username]

    # Run pg_dump
    env = db_config[:password] ? { "PGPASSWORD" => db_config[:password] } : {}
    cmd = ["pg_dump", "-Fc"]
    cmd += ["-h", host] if host
    cmd += ["-p", port.to_s] if port
    cmd += ["-U", username] if username
    cmd << database

    success = system(env, *cmd, out: local_path.to_s, err: "/dev/null")

    unless success
      Rails.logger.error "[DbBackupJob] pg_dump failed"
      raise "pg_dump failed"
    end

    file_size = File.size(local_path)
    Rails.logger.info "[DbBackupJob] Dump complete: #{(file_size / 1024.0 / 1024.0).round(2)} MB"

    # Upload to S3
    s3 = Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-east-1",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )

    bucket = Rails.application.credentials.dig(:aws, :bucket)
    s3_key = "#{backup_prefix}/#{filename}"

    File.open(local_path, "rb") do |file|
      s3.put_object(
        bucket: bucket,
        key: s3_key,
        body: file,
        content_type: "application/octet-stream",
        metadata: {
          "database" => database,
          "environment" => Rails.env,
          "created_at" => Time.current.iso8601
        }
      )
    end

    Rails.logger.info "[DbBackupJob] Uploaded to s3://#{bucket}/#{s3_key}"

    # Cleanup local file
    File.delete(local_path)

    # Apply rotation policy
    apply_retention_policy(s3, bucket)

    Rails.logger.info "[DbBackupJob] Backup complete!"
  end

  private

  DAILY_RETENTION = 7
  WEEKLY_RETENTION = 3
  MONTHLY_RETENTION = 12
  def backup_prefix
    env_dir = Rails.env.production? ? "prod" : "dev"
    "db_backups/#{env_dir}"
  end

  def apply_retention_policy(s3, bucket)
    response = s3.list_objects_v2(bucket: bucket, prefix: "#{backup_prefix}/")
    return if response.contents.empty?

    backups = response.contents.sort_by(&:last_modified).reverse
    retention_status = analyze_retention(backups)

    to_delete = backups.select { |b| retention_status[b.key] == "delete" }
    return if to_delete.empty?

    to_delete.each do |object|
      s3.delete_object(bucket: bucket, key: object.key)
    end

    Rails.logger.info "[DbBackupJob] Rotation: deleted #{to_delete.size}, kept #{backups.size - to_delete.size}"
  end

  def analyze_retention(backups)
    result = {}
    daily_count = 0
    weekly_count = 0
    monthly_count = 0
    seen_weeks = Set.new
    seen_months = Set.new

    backups.sort_by(&:last_modified).reverse.each do |backup|
      date = backup.last_modified.to_date
      week_key = date.strftime("%Y-W%W")
      month_key = date.strftime("%Y-%m")

      if !seen_months.include?(month_key) && monthly_count < MONTHLY_RETENTION
        result[backup.key] = "monthly"
        monthly_count += 1
        seen_months.add(month_key)
        seen_weeks.add(week_key)
        daily_count += 1 if daily_count < DAILY_RETENTION
        next
      end

      if !seen_weeks.include?(week_key) && weekly_count < WEEKLY_RETENTION
        result[backup.key] = "weekly"
        weekly_count += 1
        seen_weeks.add(week_key)
        daily_count += 1 if daily_count < DAILY_RETENTION
        next
      end

      if daily_count < DAILY_RETENTION
        result[backup.key] = "daily"
        daily_count += 1
        seen_weeks.add(week_key)
        seen_months.add(month_key)
        next
      end

      result[backup.key] = "delete"
    end

    result
  end
end
