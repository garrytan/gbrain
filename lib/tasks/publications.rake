namespace :publications do
  desc "Seed all publications from db/seeds/publications.rb"
  task seed: :environment do
    load Rails.root.join("db/seeds/publications.rb")
  end

  desc "Analyze a publication to discover URLs"
  task :analyze, [ :slug ] => :environment do |t, args|
    pub = Publication.find_by!(slug: args[:slug])
    puts "Analyzing #{pub.name}..."
    PublicationAnalyzeJob.perform_now(pub.id)
    pub.reload
    puts "Done. Found #{pub.crawl_notes&.dig('total_discovered') || 0} URLs."
    puts "New URLs: #{pub.crawl_notes&.dig('new_count') || 0}"
  end

  desc "Analyze all active publications"
  task analyze_all: :environment do
    Publication.active.find_each do |pub|
      puts "Analyzing #{pub.name}..."
      PublicationAnalyzeJob.perform_now(pub.id)
      pub.reload
      puts "  Found #{pub.crawl_notes&.dig('total_discovered') || 0} URLs (#{pub.crawl_notes&.dig('new_count') || 0} new)"
    end
    puts "All publications analyzed."
  end

  desc "Sync a publication (crawl new articles)"
  task :sync, [ :slug ] => :environment do |t, args|
    pub = Publication.find_by!(slug: args[:slug])
    puts "Syncing #{pub.name}..."
    PublicationSyncJob.perform_now(pub.id)
    pub.reload
    puts "Done. Total articles: #{pub.article_count}"
  end

  desc "Sync all active publications"
  task sync_all: :environment do
    Publication.active.find_each do |pub|
      puts "Syncing #{pub.name}..."
      PublicationSyncJob.perform_now(pub.id)
      pub.reload
      puts "  Done. Total articles: #{pub.article_count}"
    end
    puts "All publications synced."
  end

  desc "List all publications"
  task list: :environment do
    puts "Publications:"
    puts "-" * 90
    puts "#{'SLUG'.ljust(20)} #{'NAME'.ljust(25)} #{'STATUS'.ljust(10)} #{'ARTICLES'.ljust(10)} LAST CRAWLED"
    puts "-" * 90
    Publication.order(:name).each do |pub|
      status = pub.active? ? "active" : "inactive"
      last_crawled = pub.last_crawled_at&.strftime("%Y-%m-%d %H:%M") || "never"
      puts "#{pub.slug.ljust(20)} #{pub.name.ljust(25)} #{status.ljust(10)} #{(pub.article_count || 0).to_s.ljust(10)} #{last_crawled}"
    end
  end
end
