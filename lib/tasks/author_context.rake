namespace :author_context do
  desc "Backfill author context (name, bio, followers) from XPost data into ContentSource metadata"
  task backfill: :environment do
    log_file = Rails.root.join("log", "author_context_backfill.log")
    file = File.open(log_file, "w")
    file.sync = true

    original_stdout = $stdout
    $stdout = Class.new {
      define_method(:initialize) { |f, o| @file, @original = f, o }
      define_method(:write) { |s| @file.write(s); @original.write(s) }
      define_method(:flush) { @file.flush; @original.flush }
    }.new(file, original_stdout)
    at_exit { $stdout = original_stdout; file.close }

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    begin
      sources = ContentSource.where(source_type: :tweet)
      total = sources.count
      log.call "Found #{total} tweet ContentSources to check"

      updated = 0
      skipped = 0
      missing = 0

      sources.find_each.with_index do |source, index|
        tweet_id = source.metadata&.dig("tweet_id")

        unless tweet_id
          skipped += 1
          next
        end

        # Skip if already has author_name
        if source.metadata&.dig("author_name").present?
          skipped += 1
          next
        end

        x_post = XPost.find_by(tweet_id: tweet_id)
        unless x_post&.raw_api_response
          missing += 1
          next
        end

        author = x_post.raw_api_response["author"] || {}
        next if author.empty?

        new_metadata = source.metadata.merge(
          "author_name" => author["name"],
          "author_bio" => author["description"],
          "author_followers" => author.dig("public_metrics", "followers_count"),
          "author_verified" => author["verified"]
        ).compact

        source.update!(metadata: new_metadata)
        updated += 1

        if (index + 1) % 100 == 0
          pct = ((index + 1).to_f / total * 100).round(1)
          log.call "[#{index + 1}/#{total}] (#{pct}%) Updated: #{updated}, Skipped: #{skipped}, Missing XPost: #{missing}"
        end
      end

      log.call "Complete! Updated: #{updated}, Skipped: #{skipped}, Missing XPost: #{missing}"

    rescue => e
      log.call "FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(15).join("\n")
      raise
    end
  end

  desc "Show stats on author context coverage"
  task stats: :environment do
    tweet_sources = ContentSource.where(source_type: :tweet)
    total = tweet_sources.count

    with_name = tweet_sources.where("metadata->>'author_name' IS NOT NULL AND metadata->>'author_name' != ''").count
    with_bio = tweet_sources.where("metadata->>'author_bio' IS NOT NULL AND metadata->>'author_bio' != ''").count
    with_followers = tweet_sources.where("metadata->>'author_followers' IS NOT NULL").count

    puts "Author Context Coverage:"
    puts "  Total tweet sources: #{total}"
    puts "  With author_name: #{with_name} (#{(with_name.to_f / total * 100).round(1)}%)"
    puts "  With author_bio: #{with_bio} (#{(with_bio.to_f / total * 100).round(1)}%)"
    puts "  With author_followers: #{with_followers} (#{(with_followers.to_f / total * 100).round(1)}%)"
  end
end
