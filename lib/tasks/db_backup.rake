namespace :db do
  namespace :backup do
    # S3 prefix for backups (env-specific subdirectory)
    # NOTE: Must be a lambda/proc, not a method - Rake task blocks can't access
    # singleton methods defined with `def self.` on the namespace module.
    BACKUP_PREFIX = -> { "db_backups/#{Rails.env.production? ? 'prod' : 'dev'}" }

    # Retention policy
    DAILY_RETENTION = 7      # Keep last 7 daily backups
    WEEKLY_RETENTION = 3     # Keep 3 weekly backups (Sundays)
    MONTHLY_RETENTION = 12   # Keep 12 monthly backups (1st of month)

    desc "Create database backup and upload to S3"
    task create: :environment do
      require "aws-sdk-s3"

      date_str = Time.current.strftime("%Y-%m-%d")
      random_suffix = SecureRandom.alphanumeric(5).downcase
      filename = "#{date_str}-#{random_suffix}.sql"
      local_path = Rails.root.join("tmp", filename)

      puts "[#{Time.current.strftime('%H:%M:%S')}] Starting database backup..."

      # Get database config
      db_config = ActiveRecord::Base.connection_db_config.configuration_hash
      database = db_config[:database]
      host = db_config[:host]
      port = db_config[:port]
      username = db_config[:username]

      # Build pg_dump command
      env = db_config[:password] ? { "PGPASSWORD" => db_config[:password] } : {}
      cmd = ["pg_dump", "-Fc"]  # Custom format (compressed)
      cmd += ["-h", host] if host
      cmd += ["-p", port.to_s] if port
      cmd += ["-U", username] if username
      cmd << database

      puts "[#{Time.current.strftime('%H:%M:%S')}] Dumping #{database}..."

      # Run pg_dump
      success = system(env, *cmd, out: local_path.to_s, err: $stderr)

      unless success
        puts "ERROR: pg_dump failed"
        exit 1
      end

      file_size = File.size(local_path)
      puts "[#{Time.current.strftime('%H:%M:%S')}] Dump complete: #{(file_size / 1024.0 / 1024.0).round(2)} MB"

      # Upload to S3
      puts "[#{Time.current.strftime('%H:%M:%S')}] Uploading to S3..."

      s3 = backup_s3_client
      bucket = backup_s3_bucket
      s3_key = "#{BACKUP_PREFIX.call}/#{filename}"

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

      puts "[#{Time.current.strftime('%H:%M:%S')}] Uploaded to s3://#{bucket}/#{s3_key}"

      # Cleanup local file
      File.delete(local_path)

      puts "[#{Time.current.strftime('%H:%M:%S')}] Backup complete!"
    end

    desc "Run daily backup with rotation (for cron)"
    task cron: :environment do
      Rake::Task["db:backup:create"].invoke
      Rake::Task["db:backup:rotate"].invoke
    end

    desc "List available backups in S3 (use env=prod to list production backups)"
    task :list, [:env] => :environment do |_t, args|
      require "aws-sdk-s3"

      source_env = args[:env] || (Rails.env.production? ? "prod" : "dev")
      prefix = "db_backups/#{source_env}"

      s3 = backup_s3_client
      bucket = backup_s3_bucket

      puts "Backups in s3://#{bucket}/#{prefix}/"
      puts "Retention: #{DAILY_RETENTION} daily, #{WEEKLY_RETENTION} weekly, #{MONTHLY_RETENTION} monthly"
      puts ""

      response = s3.list_objects_v2(bucket: bucket, prefix: "#{prefix}/")

      if response.contents.empty?
        puts "  (no backups found)"
        next
      end

      backups = response.contents.sort_by(&:last_modified).reverse
      retention_status = analyze_retention(backups)

      backups.each do |object|
        filename = object.key.sub("#{prefix}/", "")
        size_mb = (object.size / 1024.0 / 1024.0).round(2)
        age = time_ago_in_words(object.last_modified)
        status = retention_status[object.key] || "delete"
        marker = status == "delete" ? "  " : "* "
        puts "#{marker}#{filename}  (#{size_mb} MB, #{age} ago) [#{status}]"
      end

      puts ""
      puts "* = kept by retention policy"
      puts "To restore: bin/rails 'db:backup:restore[FILENAME,#{source_env}]'"
    end

    desc "Apply retention policy (keep 7 daily, 3 weekly, 12 monthly)"
    task rotate: :environment do
      require "aws-sdk-s3"

      puts "[#{Time.current.strftime('%H:%M:%S')}] Applying retention policy..."
      puts "  Keep: #{DAILY_RETENTION} daily, #{WEEKLY_RETENTION} weekly, #{MONTHLY_RETENTION} monthly"

      s3 = backup_s3_client
      bucket = backup_s3_bucket

      response = s3.list_objects_v2(bucket: bucket, prefix: "#{BACKUP_PREFIX.call}/")

      if response.contents.empty?
        puts "  No backups found."
        next
      end

      backups = response.contents.sort_by(&:last_modified).reverse
      retention_status = analyze_retention(backups)

      to_delete = backups.select { |b| retention_status[b.key] == "delete" }

      if to_delete.empty?
        puts "  No backups to delete."
        next
      end

      to_delete.each do |object|
        filename = object.key.sub("#{BACKUP_PREFIX.call}/", "")
        puts "  Deleting #{filename}..."
        s3.delete_object(bucket: bucket, key: object.key)
      end

      kept = backups.size - to_delete.size
      puts "[#{Time.current.strftime('%H:%M:%S')}] Deleted #{to_delete.size}, kept #{kept}"
    end

    desc "Download and restore a backup from S3 (use env=prod to restore from production)"
    task :restore, [:filename, :env] => :environment do |_t, args|
      require "aws-sdk-s3"
      require_relative "../backup_cache"

      filename = args[:filename]
      source_env = args[:env] || (Rails.env.production? ? "prod" : "dev")
      prefix = "db_backups/#{source_env}"

      unless filename
        puts "Usage: bin/rails 'db:backup:restore[latest,prod]'    # restore latest prod backup"
        puts "       bin/rails 'db:backup:restore[filename,prod]'  # restore specific prod backup"
        puts "Run 'bin/rails db:backup:list' or 'bin/rails \"db:backup:list[prod]\"' to see available backups"
        exit 1
      end

      s3 = backup_s3_client
      bucket = backup_s3_bucket

      # Resolve "latest" to actual filename
      if filename.downcase == "latest"
        response = s3.list_objects_v2(bucket: bucket, prefix: "#{prefix}/")

        if response.contents.empty?
          puts "ERROR: No backups found in #{prefix}/"
          exit 1
        end

        latest = response.contents.max_by(&:last_modified)
        filename = latest.key.sub("#{prefix}/", "")
        puts "[#{Time.current.strftime('%H:%M:%S')}] Resolved 'latest' to: #{filename}"
      end

      # Safety check: don't restore prod backup to prod DB from dev machine
      if source_env == "prod" && !Rails.env.development?
        puts "ERROR: Restoring prod backups is only allowed in development environment"
        exit 1
      end

      s3_key = "#{prefix}/#{filename}"

      # Download (or use cached copy) and place in tmp/
      begin
        local_path = BackupCache.fetch(
          s3_client: s3,
          bucket: bucket,
          s3_key: s3_key,
          filename: filename,
          local_dir: Rails.root.join("tmp")
        )
      rescue Aws::S3::Errors::NoSuchKey
        puts "ERROR: Backup not found: #{s3_key}"
        exit 1
      end

      # Get database config
      db_config = ActiveRecord::Base.connection_db_config.configuration_hash
      database = db_config[:database]
      host = db_config[:host]
      port = db_config[:port]
      username = db_config[:username]

      puts ""
      puts "WARNING: This will DROP and recreate the database '#{database}'"
      puts "Environment: #{Rails.env}"
      puts ""

      unless ENV["CONFIRM_RESTORE"] == "1"
        print "Type 'yes' to continue: "
        confirmation = $stdin.gets&.strip

        unless confirmation == "yes"
          puts "Aborted."
          File.delete(local_path) if File.exist?(local_path)
          exit 1
        end
      end

      # Drop connections and recreate database
      puts "[#{Time.current.strftime('%H:%M:%S')}] Dropping existing database..."
      ActiveRecord::Base.connection.disconnect!

      env = db_config[:password] ? { "PGPASSWORD" => db_config[:password] } : {}

      # Build connection args (only include if present)
      conn_args = []
      conn_args += ["-h", host] if host.present?
      conn_args += ["-p", port.to_s] if port.present?
      conn_args += ["-U", username] if username.present?

      # Terminate existing connections
      system(env,
        "psql", *conn_args, "-d", "postgres",
        "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '#{database}' AND pid <> pg_backend_pid();",
        out: File::NULL, err: File::NULL
      )

      # Drop and recreate
      system(env, "dropdb", *conn_args, "--if-exists", database)
      system(env, "createdb", *conn_args, database)

      # Restore
      puts "[#{Time.current.strftime('%H:%M:%S')}] Restoring database..."
      success = system(env,
        "pg_restore",
        *conn_args,
        "-d", database,
        "--no-owner",
        "--no-privileges",
        local_path.to_s
      )

      # Cleanup workspace-local copy (cached copy stays in ~/.garryslist_cache/)
      File.delete(local_path) if File.exist?(local_path)

      if success
        puts "[#{Time.current.strftime('%H:%M:%S')}] Restore complete!"
      else
        puts "WARNING: pg_restore reported errors (this is often normal for ownership/privilege warnings)"
      end

      # Clear production sessions to prevent cookie collisions in dev.
      # Without this, a browser's session_id cookie can match a production
      # session belonging to a different user (e.g., you reload and suddenly
      # you're logged in as someone else).
      unless Rails.env.production?
        cleared = Session.clear_after_restore!
        puts "[#{Time.current.strftime('%H:%M:%S')}] Cleared #{cleared} sessions (prevents cookie collisions with restored sessions)"
        Rails.cache.clear
        puts "[#{Time.current.strftime('%H:%M:%S')}] Cleared Rails cache (prevents stale homepage/fragment data)"

        # Record the restore timestamp so Claude knows structure.sql diffs are from prod
        context_dir = Rails.root.join(".context")
        if context_dir.directory?
          File.write(context_dir.join("last_prod_load_time.yml"), { "loaded_at" => Time.current.iso8601, "backup_file" => resolved }.to_yaml)
          puts "[#{Time.current.strftime('%H:%M:%S')}] Wrote .context/last_prod_load_time.yml"
        end
      end
    end

    namespace :cache do
      desc "List cached backup files in ~/.garryslist_cache/prod_db_cache/"
      task list: :environment do
        require_relative "../backup_cache"

        entries = BackupCache.list

        if entries.empty?
          puts "No cached backups."
          puts "Cache dir: #{BackupCache.cache_dir}"
          next
        end

        puts "Cached backups in #{BackupCache.cache_dir}/"
        puts ""

        total_bytes = 0
        entries.each do |entry|
          size_mb = (entry[:size_bytes] / 1024.0 / 1024.0).round(2)
          age = time_ago_in_words(entry[:cached_at])
          total_bytes += entry[:size_bytes]
          puts "  #{entry[:filename]}  (#{size_mb} MB, cached #{age} ago)"
        end

        total_mb = (total_bytes / 1024.0 / 1024.0).round(2)
        puts ""
        puts "#{entries.size} file(s), #{total_mb} MB total"
        puts "To clear: bin/rails db:backup:cache:clear"
      end

      desc "Clear all cached backup files"
      task clear: :environment do
        require_relative "../backup_cache"

        freed = BackupCache.clear
        freed_mb = (freed / 1024.0 / 1024.0).round(2)

        if freed > 0
          puts "Cleared #{freed_mb} MB from #{BackupCache.cache_dir}"
        else
          puts "Cache already empty."
        end
      end
    end

    private

    def backup_s3_client
      require "aws-sdk-s3"
      Aws::S3::Client.new(
        region: Rails.application.credentials.dig(:aws, :region) || "us-east-1",
        access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
        secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
      )
    end

    def backup_s3_bucket
      Rails.application.credentials.dig(:aws, :bucket)
    end

    # Analyze which backups to keep based on retention policy
    # Returns hash of { s3_key => "daily"|"weekly"|"monthly"|"delete" }
    def analyze_retention(backups)
      result = {}
      daily_count = 0
      weekly_count = 0
      monthly_count = 0
      seen_weeks = Set.new
      seen_months = Set.new

      # Process newest first
      backups.sort_by(&:last_modified).reverse.each do |backup|
        date = backup.last_modified.to_date
        week_key = date.strftime("%Y-W%W")
        month_key = date.strftime("%Y-%m")

        # Check if this is the first backup of a new month (monthly retention)
        if !seen_months.include?(month_key) && monthly_count < MONTHLY_RETENTION
          result[backup.key] = "monthly"
          monthly_count += 1
          seen_months.add(month_key)
          seen_weeks.add(week_key)  # Also counts as weekly
          daily_count += 1 if daily_count < DAILY_RETENTION  # Also counts as daily
          next
        end

        # Check if this is the first backup of a new week (weekly retention)
        if !seen_weeks.include?(week_key) && weekly_count < WEEKLY_RETENTION
          result[backup.key] = "weekly"
          weekly_count += 1
          seen_weeks.add(week_key)
          daily_count += 1 if daily_count < DAILY_RETENTION  # Also counts as daily
          next
        end

        # Daily retention (most recent N)
        if daily_count < DAILY_RETENTION
          result[backup.key] = "daily"
          daily_count += 1
          seen_weeks.add(week_key)
          seen_months.add(month_key)
          next
        end

        # Mark for deletion
        result[backup.key] = "delete"
      end

      result
    end

    def time_ago_in_words(time)
      seconds = Time.current - time
      case seconds
      when 0..59 then "#{seconds.to_i}s"
      when 60..3599 then "#{(seconds / 60).to_i}m"
      when 3600..86399 then "#{(seconds / 3600).to_i}h"
      else "#{(seconds / 86400).to_i}d"
      end
    end
  end
end
