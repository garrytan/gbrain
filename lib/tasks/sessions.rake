namespace :sessions do
  desc "Clear all sessions (dev only) — forces everyone to re-login"
  task clear: :environment do
    abort "This task is only available in development." unless Rails.env.development?

    count = Session.clear_after_restore!
    puts "Cleared #{count} session(s). All users will need to re-login."
  end

  desc "Delete expired sessions (older than 30 days)"
  task cleanup: :environment do
    count = Session.where("created_at < ?", 30.days.ago).delete_all
    puts "Deleted #{count} expired session(s)."
  end
end
