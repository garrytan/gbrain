class RecleanTruncatedArticles < ActiveRecord::Migration[8.0]
  # Re-clean articles whose clean_content was truncated by the old LLM-based
  # extraction (Haiku max_tokens: 8000). Uses the new regex-based
  # ArticleContentCleaner — no external API calls, purely deterministic.
  def up
    # Data-only migration — skipped during deploy, run via rake task instead:
    #   bin/rails runner "RecleanTruncatedArticles.new.reclean!"
    say "Skipping data migration (run manually via rake task)"
  end

  # Extracted so it can be run outside of deploy
  def reclean!
    cleaner = Object.new.extend(ArticleContentCleaner)

    scope = ContentSource.where(source_type: "article")
      .where.not(raw_content: nil)
      .where("clean_content IS NULL OR LENGTH(clean_content) < LENGTH(raw_content) * 0.2")

    total = scope.count
    puts "#{total} truncated articles to reclean"
    return if total == 0

    updated = 0
    errors = 0
    scope.find_each do |source|
      cleaned = Timeout.timeout(5) { cleaner.clean_markdown_content(source.raw_content) }
      if cleaned.present?
        source.update_column(:clean_content, cleaned)
        updated += 1
      end
    rescue => e
      errors += 1
      puts "  Skipped ContentSource##{source.id}: #{e.class} - #{e.message}"
    end

    puts "Updated #{updated} of #{total} articles (#{errors} errors)"
  end

  def down
    # No-op: we can't restore the old LLM-generated clean_content
  end
end
