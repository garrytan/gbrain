namespace :welcome do
  desc "Generate welcome emails for applied members who don't have one yet (queues jobs)"
  task generate: :environment do
    log_path = Rails.root.join("log/welcome_generate.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      memberships = Membership.applied
        .includes(user: [:applicant_screening])
        .order(created_at: :desc)

      user_ids = memberships.map(&:user_id)
      existing_user_ids = UserEmail.welcomes.where(user_id: user_ids).pluck(:user_id)
      missing = memberships.reject { |m| existing_user_ids.include?(m.user_id) }

      log.call "=" * 60
      log.call "welcome:generate started"
      log.call "Log file: #{log_path}"
      log.call "#{missing.size} applied members without welcome emails (#{memberships.count} total applied)"
      log.call "=" * 60

      if missing.empty?
        log.call "Nothing to do."
        next
      end

      missing.each_with_index do |membership, index|
        user = membership.user
        pct = ((index + 1).to_f / missing.size * 100).round
        log.call "[#{index + 1}/#{missing.size}] (#{pct}%) Queuing #{user.name || user.email_address}"

        UserEmail.create!(user: user, email_type: "welcome", status: "generating")
        WelcomeEmailGenerationJob.perform_later(user.id)
      end

      log.call ""
      log.call "=" * 60
      log.call "welcome:generate complete. Queued #{missing.size} jobs on :low queue."
      log.call "=" * 60
    rescue => e
      log.call "FATAL: #{e.class} - #{e.message}"
      log.call e.backtrace&.first(5)&.join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Regenerate welcome emails for applied members (queues jobs, replaces existing unsent)"
  task regenerate: :environment do
    log_path = Rails.root.join("log/welcome_regenerate.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      memberships = Membership.applied
        .includes(user: [:applicant_screening, :welcome_emails])
        .order(created_at: :desc)
      total = memberships.count

      log.call "=" * 60
      log.call "welcome:regenerate started"
      log.call "Log file: #{log_path}"
      log.call "#{total} applied members to regenerate"
      log.call "=" * 60

      if total == 0
        log.call "Nothing to do."
        next
      end

      memberships.each_with_index do |membership, index|
        user = membership.user
        pct = ((index + 1).to_f / total * 100).round
        log.call "[#{index + 1}/#{total}] (#{pct}%) Queuing #{user.name || user.email_address}"

        previous_diff = user.welcome_emails.last&.diff
        unsent = user.welcome_emails.where.not(status: "sent")
        if unsent.any?
          log.call "  Deleting #{unsent.count} existing unsent welcome email(s)"
          unsent.destroy_all
        end

        UserEmail.create!(user: user, email_type: "welcome", status: "generating")
        WelcomeEmailGenerationJob.perform_later(user.id, corrections: previous_diff)
      end

      log.call ""
      log.call "=" * 60
      log.call "welcome:regenerate complete. Queued #{total} jobs on :low queue."
      log.call "=" * 60
    rescue => e
      log.call "FATAL: #{e.class} - #{e.message}"
      log.call e.backtrace&.first(5)&.join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
