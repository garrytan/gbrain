namespace :emails do
  desc "Fix emails stuck in 'sending' status by checking EmailEvent records"
  task fix_stuck_sending: :environment do
    stuck = UserEmail.where(status: "sending")
    puts "Found #{stuck.count} emails stuck in 'sending' status"
    puts

    fixed = 0
    no_confirmation = 0

    stuck.find_each do |email|
      user = email.user
      next unless user

      # Check if Resend delivered it (webhook may have been missed)
      events = EmailEvent.where(user_id: user.id, event_type: "delivered")
                         .where("created_at >= ?", email.updated_at - 1.hour)

      if events.any?
        email.update!(status: "sent", sent_at: events.first.created_at)
        puts "  [FIXED] Email ##{email.id} (#{user.name}) → marked sent (delivery confirmed by EmailEvent)"
        fixed += 1
      else
        # No delivery confirmation — mark as failed so admin can resend
        email.update!(status: "failed", error_message: "Stuck in sending — no delivery confirmation found. Safe to resend.")
        puts "  [FAILED] Email ##{email.id} (#{user.name}) → marked failed (no delivery confirmation)"
        no_confirmation += 1
      end
    end

    puts
    puts "Done: #{fixed} marked sent, #{no_confirmation} marked failed (can be resent)"
  end

  desc "Fix emails stuck in 'generating' status (>10 min old)"
  task fix_stuck_generating: :environment do
    cutoff = 10.minutes.ago
    stuck = UserEmail.where(status: "generating").where("updated_at < ?", cutoff)
    puts "Found #{stuck.count} emails stuck in 'generating' status (older than 10 min)"
    puts

    stuck.find_each do |email|
      user = email.user
      name = user&.name || "unknown"
      email.update!(status: "failed", error_message: "Stuck in generating for >10 min. Job likely crashed. Regenerate to retry.")
      puts "  [FIXED] Email ##{email.id} (#{name}) → marked failed"
    end

    puts
    puts "Done: #{stuck.count} emails marked as failed (can be regenerated)"
  end
end
