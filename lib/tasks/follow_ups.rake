namespace :follow_ups do
  desc "Generate follow-ups from idle conversations and processed replies"
  task generate: :environment do
    ProcessFollowUpsJob.perform_now
  end

  desc "Expire follow-ups past their expires_at"
  task expire: :environment do
    count = FollowUp.active.where("expires_at < ?", Time.current).update_all(status: "expired")
    puts "Expired #{count} follow-ups"
  end

  desc "Show follow-up counts by status"
  task stats: :environment do
    puts "Follow-up stats:"
    FollowUp.group(:status).count.sort_by { |_, v| -v }.each do |status, count|
      puts "  #{status}: #{count}"
    end
    puts "  total: #{FollowUp.count}"
  end
end
