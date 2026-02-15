namespace :subscribers do
  desc "Migrate EmailSubscribers to Users (legacy subscribers)"
  task migrate: :environment do
    puts "Migrating EmailSubscribers → Users..."
    puts "Total EmailSubscribers: #{EmailSubscriber.count}"
    puts "Existing Users: #{User.count}"
    puts ""

    result = SubscriberMigrationService.new.migrate_all

    puts ""
    puts "Results:"
    puts "  Migrated:         #{result.migrated}"
    puts "  Skipped (exists): #{result.skipped_existing}"
    puts "  Skipped (invalid):#{result.skipped_invalid}"
    puts "  Errors:           #{result.errors.size}"
    result.errors.each { |e| puts "    - #{e}" }
    puts ""
    puts "Legacy subscribers now: #{User.legacy_subscribers.count}"
  end
end
