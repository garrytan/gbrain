class BackfillNilCleanContent < ActiveRecord::Migration[8.0]
  # Populates clean_content for articles where it was never set.
  # Root cause: PublicationSyncJob and UrlContentFetcher weren't calling
  # ArticleContentCleaner when creating/updating ContentSource records.
  # Pure regex — no external API calls.
  def up
    cleaner = Object.new.extend(ArticleContentCleaner)

    scope = ContentSource.where(source_type: "article")
      .where(clean_content: nil)
      .where.not(raw_content: nil)

    total = scope.count
    say "#{total} articles with nil clean_content to backfill"
    return if total == 0

    updated = 0
    scope.find_each do |source|
      cleaned = cleaner.clean_markdown_content(source.raw_content)
      if cleaned.present?
        source.update_column(:clean_content, cleaned)
        updated += 1
      end
    end

    say "Updated #{updated} of #{total} articles"
  end

  def down
    # No-op: can't distinguish backfilled from originally-set clean_content
  end
end
