namespace :retention do
  desc "Backfill retention snapshots for last N weeks (default 12)"
  task :backfill, [:weeks] => :environment do |_, args|
    weeks = (args[:weeks] || 12).to_i
    puts "Backfilling retention snapshots for last #{weeks} weeks..."
    RetentionService.new.backfill(weeks: weeks)
    puts "Done. #{RetentionSnapshot.count} snapshots total."
  end
end
