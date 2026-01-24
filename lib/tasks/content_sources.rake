namespace :content_sources do
  desc "Canonicalize all existing URLs and merge duplicates"
  task canonicalize_urls: :environment do
    puts "Canonicalizing URLs for all ContentSources..."

    duplicates_merged = 0
    urls_updated = 0

    # Process in batches to handle large datasets
    ContentSource.find_each do |source|
      original_url = source.source_url
      canonical_url = ContentSource.canonicalize_url(original_url)

      next if original_url == canonical_url

      # Check if canonical URL already exists
      existing = ContentSource.find_by(source_url: canonical_url)

      if existing && existing.id != source.id
        # Merge: keep the older one, transfer any relationships
        keeper = existing.created_at < source.created_at ? existing : source
        duplicate = existing.created_at < source.created_at ? source : existing

        puts "  Merging duplicate: #{duplicate.source_url} -> #{keeper.source_url}"

        # Transfer all foreign key relationships (avoiding unique constraint violations)
        TweetLink.where(linked_content_id: duplicate.id).find_each do |link|
          existing = TweetLink.find_by(linked_content_id: keeper.id, x_account_id: link.x_account_id)
          if existing
            link.destroy  # Already have this link to keeper
          else
            link.update_column(:linked_content_id, keeper.id)
          end
        end

        TweetLink.where(tweet_id: duplicate.id).find_each do |link|
          existing = TweetLink.find_by(tweet_id: keeper.id, linked_content_id: link.linked_content_id)
          if existing
            link.destroy
          else
            link.update_column(:tweet_id, keeper.id)
          end
        end

        ArticleCrawl.where(content_source_id: duplicate.id).update_all(content_source_id: keeper.id) rescue nil
        ContentChunk.where(content_source_id: duplicate.id).destroy_all  # Delete chunks, keeper has its own
        ContentBundleItem.where(content_source_id: duplicate.id).destroy_all  # Delete bundle items
        ContentMedia.where(content_source_id: duplicate.id).destroy_all  # Delete media

        # Delete duplicate
        duplicate.destroy
        duplicates_merged += 1
      else
        # Just update the URL
        # Skip validation to avoid uniqueness check issues during batch update
        source.update_column(:source_url, canonical_url)
        urls_updated += 1
        puts "  Updated: #{original_url} -> #{canonical_url}"
      end
    end

    puts ""
    puts "Done!"
    puts "  URLs updated: #{urls_updated}"
    puts "  Duplicates merged: #{duplicates_merged}"
  end

  desc "Find duplicate URLs that would be canonicalized to the same value"
  task find_duplicates: :environment do
    puts "Finding potential duplicate URLs..."

    # Group by canonical URL
    canonical_map = Hash.new { |h, k| h[k] = [] }

    ContentSource.find_each do |source|
      canonical = ContentSource.canonicalize_url(source.source_url)
      canonical_map[canonical] << { id: source.id, original: source.source_url }
    end

    duplicates = canonical_map.select { |_, sources| sources.length > 1 }

    if duplicates.empty?
      puts "No duplicates found!"
    else
      puts "Found #{duplicates.length} groups of duplicates:"
      puts ""

      duplicates.each do |canonical, sources|
        puts "Canonical: #{canonical}"
        sources.each do |s|
          puts "  - ID #{s[:id]}: #{s[:original]}"
        end
        puts ""
      end
    end
  end
end
