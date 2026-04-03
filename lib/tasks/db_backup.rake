namespace :db do
  namespace :backup do
    desc "Create full database backup and upload to S3"
    task create: :environment do
      service = DbBackupService.new(logger: Logger.new($stdout))
      service.create_full
    end

    desc "Create lite database backup (excludes heavy tables) and upload to S3"
    task create_lite: :environment do
      service = DbBackupService.new(logger: Logger.new($stdout))
      service.create_lite
    end

    desc "Run daily backup with rotation (for cron)"
    task cron: :environment do
      Rake::Task["db:backup:create"].invoke
      begin
        Rake::Task["db:backup:create_lite"].invoke
      rescue => e
        Rails.logger.error "[db:backup:cron] Lite backup failed (full backup is safe): #{e.full_message}"
      end
      Rake::Task["db:backup:rotate"].invoke
    end

    desc "List available backups in S3 (use env=prod to list production backups)"
    task :list, [:env] => :environment do |_t, args|
      service = DbBackupService.new(logger: Logger.new($stdout))
      source_env = args[:env] || (Rails.env.production? ? "prod" : "dev")
      prefix = "db_backups/#{source_env}"

      puts "Backups in s3://#{service.s3_bucket}/#{prefix}/"
      puts ""

      backups = service.list_backups(prefix: prefix)

      if backups.empty?
        puts "  (no backups found)"
        next
      end

      backups.each do |object|
        filename = object.key.sub("#{prefix}/", "")
        size_mb = (object.size / 1024.0 / 1024.0).round(2)
        age = time_ago_in_words(object.last_modified)
        puts "  #{filename}  (#{size_mb} MB, #{age} ago)"
      end

      puts ""
      puts "To restore: bin/rails 'db:backup:restore[FILENAME,#{source_env}]'"

      # Also show lite backups if they exist
      lite_prefix = "db_backups/#{source_env}-lite"
      lite_backups = service.list_backups(prefix: lite_prefix)
      if lite_backups.any?
        puts ""
        puts "Lite backups in s3://#{service.s3_bucket}/#{lite_prefix}/"
        puts ""
        lite_backups.each do |object|
          filename = object.key.sub("#{lite_prefix}/", "")
          size_mb = (object.size / 1024.0 / 1024.0).round(2)
          age = time_ago_in_words(object.last_modified)
          puts "  #{filename}  (#{size_mb} MB, #{age} ago)"
        end
        puts ""
        puts "To restore lite: bin/rails 'db:backup:restore_lite[FILENAME,#{source_env}]'"
      end
    end

    desc "Apply retention policy (keep 7 daily, 3 weekly, 12 monthly)"
    task rotate: :environment do
      service = DbBackupService.new(logger: Logger.new($stdout))
      puts "[#{Time.current.strftime('%H:%M:%S')}] Applying retention policy..."

      service.apply_retention(prefix: DbBackupService::FULL_PREFIX.call)
      service.apply_retention(prefix: DbBackupService::LITE_PREFIX.call)

      puts "[#{Time.current.strftime('%H:%M:%S')}] Retention complete."
    end

    desc "Download and restore a backup from S3 (use env=prod to restore from production)"
    task :restore, [:filename, :env] => :environment do |_t, args|
      require_relative "../backup_cache"

      filename = args[:filename]
      source_env = args[:env] || (Rails.env.production? ? "prod" : "dev")
      prefix = "db_backups/#{source_env}"

      restore_from_prefix(prefix, filename, source_env)
    end

    desc "Download and restore a LITE backup (excludes heavy tables). Falls back to full if no lite exists."
    task :restore_lite, [:filename, :env] => :environment do |_t, args|
      require_relative "../backup_cache"

      filename = args[:filename] || "latest"
      source_env = args[:env] || (Rails.env.production? ? "prod" : "dev")
      lite_prefix = "db_backups/#{source_env}-lite"

      service = DbBackupService.new(logger: Logger.new($stdout))
      lite_backups = service.list_backups(prefix: lite_prefix)

      if lite_backups.any?
        restore_from_prefix(lite_prefix, filename, source_env, cache_subdir: "lite")
      else
        puts "WARNING: No lite backup found in #{lite_prefix}/. Falling back to full backup."
        full_prefix = "db_backups/#{source_env}"
        restore_from_prefix(full_prefix, filename, source_env)
      end
    end

    namespace :cache do
      desc "List cached backup files in ~/.garryslist_cache/prod_db_cache/"
      task list: :environment do
        require_relative "../backup_cache"

        entries = BackupCache.list
        lite_entries = BackupCache.list(subdir: "lite")

        if entries.empty? && lite_entries.empty?
          puts "No cached backups."
          puts "Cache dir: #{BackupCache.cache_dir}"
          next
        end

        if entries.any?
          puts "Full backups in #{BackupCache.cache_dir}/"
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
        end

        if lite_entries.any?
          puts ""
          puts "Lite backups in #{BackupCache.cache_dir}/lite/"
          puts ""
          total_bytes = 0
          lite_entries.each do |entry|
            size_mb = (entry[:size_bytes] / 1024.0 / 1024.0).round(2)
            age = time_ago_in_words(entry[:cached_at])
            total_bytes += entry[:size_bytes]
            puts "  #{entry[:filename]}  (#{size_mb} MB, cached #{age} ago)"
          end
          total_mb = (total_bytes / 1024.0 / 1024.0).round(2)
          puts ""
          puts "#{lite_entries.size} file(s), #{total_mb} MB total"
        end

        puts ""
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

    # Shared restore logic used by both restore and restore_lite
    def restore_from_prefix(prefix, filename, source_env, cache_subdir: nil)
      require_relative "../backup_cache"

      service = DbBackupService.new(logger: Logger.new($stdout))

      unless filename
        puts "Usage: bin/rails 'db:backup:restore[latest,prod]'"
        exit 1
      end

      # Resolve "latest" to actual filename
      if filename.downcase == "latest"
        backups = service.list_backups(prefix: prefix)
        if backups.empty?
          puts "ERROR: No backups found in #{prefix}/"
          exit 1
        end
        latest = backups.first
        filename = latest.key.sub("#{prefix}/", "")
        puts "[#{Time.current.strftime('%H:%M:%S')}] Resolved 'latest' to: #{filename}"
      end

      # Safety check — allow dev and staging (staging needs prod data for testing)
      if source_env == "prod" && !(Rails.env.development? || Rails.env.staging?)
        puts "ERROR: Restoring prod backups is only allowed in development or staging environments"
        exit 1
      end

      s3_key = "#{prefix}/#{filename}"

      # Download (or use cached copy).
      # When MAX_DOWNLOAD_SECONDS is set, fall back to cached backup if download
      # would be too slow (e.g. setup-workspace sets this to 300 = 5 minutes).
      max_dl = ENV["MAX_DOWNLOAD_SECONDS"]&.to_i
      begin
        local_path = BackupCache.fetch(
          s3_client: service.s3_client,
          bucket: service.s3_bucket,
          s3_key: s3_key,
          filename: filename,
          local_dir: Rails.root.join("tmp"),
          subdir: cache_subdir,
          max_download_seconds: max_dl
        )
      rescue Aws::S3::Errors::NoSuchKey
        puts "ERROR: Backup not found: #{s3_key}"
        exit 1
      end

      # Get database config
      db_config = ActiveRecord::Base.connection_db_config.configuration_hash
      database = db_config[:database]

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
      conn_args = []
      conn_args += ["-h", db_config[:host]] if db_config[:host].present?
      conn_args += ["-p", db_config[:port].to_s] if db_config[:port].present?
      conn_args += ["-U", db_config[:username]] if db_config[:username].present?

      system(env, "psql", *conn_args, "-d", "postgres",
        "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '#{database}' AND pid <> pg_backend_pid();",
        out: File::NULL, err: File::NULL)

      system(env, "dropdb", *conn_args, "--if-exists", database)
      system(env, "createdb", *conn_args, database)

      # Restore
      require "etc"
      jobs = [Etc.nprocessors, 4].min
      puts "[#{Time.current.strftime('%H:%M:%S')}] Restoring database (#{jobs} parallel jobs)..."
      success = system(env, "pg_restore", *conn_args, "-d", database,
        "--no-owner", "--no-privileges", "--jobs=#{jobs}", local_path.to_s)

      File.delete(local_path) if File.exist?(local_path)

      if success
        puts "[#{Time.current.strftime('%H:%M:%S')}] Restore complete!"
      else
        puts "WARNING: pg_restore reported errors (this is often normal for ownership/privilege warnings)"
      end

      # Clear sessions and cache
      unless Rails.env.production?
        cleared = Session.clear_after_restore!
        puts "[#{Time.current.strftime('%H:%M:%S')}] Cleared #{cleared} sessions (prevents cookie collisions)"
        Rails.cache.clear
        puts "[#{Time.current.strftime('%H:%M:%S')}] Cleared Rails cache"
      end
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
