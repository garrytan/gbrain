require "aws-sdk-s3"

class DbBackupService
  FULL_PREFIX = -> { "db_backups/#{Rails.env.production? ? 'prod' : 'dev'}" }
  LITE_PREFIX = -> { "db_backups/#{Rails.env.production? ? 'prod-lite' : 'dev-lite'}" }

  LITE_EXCLUDE_TABLES = %w[content_chunks x_posts processing_runs ingest_logs].freeze
  # Schema kept (empty tables), plus dependent child tables' data excluded
  # to avoid FK violations on restore. Chain: content_sources → article_crawls
  # → article_analyses → article_entity_mentions/article_figure_mentions, etc.
  # posts excluded for size (211MB) — 50 recent posts loaded from full backup cache.
  # user_memories excluded for size (144MB) — not needed for local dev.
  LITE_EXCLUDE_DATA_TABLES = %w[
    user_emails content_sources posts user_memories
    article_crawls article_analyses content_bundle_items
    tweet_links link_clicks user_replies email_events video_gens post_versions
    article_entity_mentions article_figure_mentions email_attachments
    follow_ups highlight_sets
  ].freeze

  DAILY_RETENTION = 7
  WEEKLY_RETENTION = 3
  MONTHLY_RETENTION = 12

  def initialize(logger: Rails.logger)
    @logger = logger
  end

  # Full database backup — all tables, all data
  def create_full
    log "Starting full database backup..."
    filename = generate_filename
    local_path = Rails.root.join("tmp", filename)

    begin
      run_pg_dump(local_path)
      s3_key = "#{FULL_PREFIX.call}/#{filename}"
      upload_to_s3(local_path, s3_key)
      log "Full backup complete: #{s3_key}"
      s3_key
    ensure
      File.delete(local_path) if File.exist?(local_path)
    end
  end

  # Lite backup — excludes heavy tables, keeps schema for user_emails/content_sources
  def create_lite
    log "Starting lite database backup..."
    filename = generate_filename
    local_path = Rails.root.join("tmp", "lite-#{filename}")

    begin
      run_pg_dump(local_path, exclude_tables: LITE_EXCLUDE_TABLES, exclude_data_tables: LITE_EXCLUDE_DATA_TABLES)
      s3_key = "#{LITE_PREFIX.call}/#{filename}"
      upload_to_s3(local_path, s3_key)
      log "Lite backup complete: #{s3_key}"
      s3_key
    ensure
      File.delete(local_path) if File.exist?(local_path)
    end
  end

  # Apply retention policy to a given S3 prefix
  def apply_retention(prefix:)
    backups = list_all_objects(prefix: prefix)
    return if backups.empty?

    backups = backups.sort_by(&:last_modified).reverse
    retention_status = analyze_retention(backups)

    to_delete = backups.select { |b| retention_status[b.key] == "delete" }
    return if to_delete.empty?

    to_delete.each do |object|
      s3_client.delete_object(bucket: s3_bucket, key: object.key)
    end

    log "Rotation (#{prefix}): deleted #{to_delete.size}, kept #{backups.size - to_delete.size}"
  end

  # List available backups for a given prefix (paginated — handles >1000 objects)
  def list_backups(prefix:)
    list_all_objects(prefix: prefix).sort_by(&:last_modified).reverse
  end

  def s3_client
    @s3_client ||= Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-east-1",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )
  end

  def s3_bucket
    @s3_bucket ||= Rails.application.credentials.dig(:aws, :bucket)
  end

  private

  def generate_filename
    date_str = Time.current.strftime("%Y-%m-%d")
    random_suffix = SecureRandom.alphanumeric(5).downcase
    "#{date_str}-#{random_suffix}.sql"
  end

  def run_pg_dump(output_path, exclude_tables: [], exclude_data_tables: [])
    db_config = ActiveRecord::Base.connection_db_config.configuration_hash
    env = db_config[:password] ? { "PGPASSWORD" => db_config[:password] } : {}

    cmd = ["pg_dump", "-Fc"]
    cmd += ["-h", db_config[:host]] if db_config[:host]
    cmd += ["-p", db_config[:port].to_s] if db_config[:port]
    cmd += ["-U", db_config[:username]] if db_config[:username]

    exclude_tables.each { |t| cmd += ["--exclude-table", t] }
    exclude_data_tables.each { |t| cmd += ["--exclude-table-data", t] }

    cmd << db_config[:database]

    log "Dumping #{db_config[:database]}..."
    success = system(env, *cmd, out: output_path.to_s, err: $stderr)

    unless success
      raise "pg_dump failed"
    end

    file_size = File.size(output_path)
    log "Dump complete: #{(file_size / 1024.0 / 1024.0).round(2)} MB"
  end

  def upload_to_s3(local_path, s3_key)
    log "Uploading to S3: #{s3_key}..."
    s3_resource = Aws::S3::Resource.new(client: s3_client)
    obj = s3_resource.bucket(s3_bucket).object(s3_key)
    obj.upload_file(local_path.to_s, content_type: "application/octet-stream", metadata: {
      "database" => ActiveRecord::Base.connection_db_config.configuration_hash[:database],
      "environment" => Rails.env,
      "created_at" => Time.current.iso8601
    })
    log "Uploaded to s3://#{s3_bucket}/#{s3_key}"
  end

  def list_all_objects(prefix:)
    objects = []
    response = s3_client.list_objects_v2(bucket: s3_bucket, prefix: "#{prefix}/")
    objects.concat(response.contents)
    while response.is_truncated
      response = s3_client.list_objects_v2(bucket: s3_bucket, prefix: "#{prefix}/", continuation_token: response.next_continuation_token)
      objects.concat(response.contents)
    end
    objects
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
        weekly_count += 1 if weekly_count < WEEKLY_RETENTION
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

  def log(message)
    @logger.info "[DbBackupService] #{message}"
  end
end
