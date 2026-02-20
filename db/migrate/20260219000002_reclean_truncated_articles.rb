class RecleanTruncatedArticles < ActiveRecord::Migration[8.0]
  # Re-clean articles whose clean_content was truncated by the old LLM-based
  # extraction (Haiku max_tokens: 8000). Uses the new regex-based
  # ArticleContentCleaner — no external API calls, purely deterministic.
  def up
    cleaner = Object.new.extend(ArticleContentCleaner)

    # Scope: articles with raw_content where clean_content is nil or < 20% of raw
    scope = ContentSource.where(source_type: "article")
      .where.not(raw_content: nil)
      .where("clean_content IS NULL OR LENGTH(clean_content) < LENGTH(raw_content) * 0.2")

    total = scope.count
    say "#{total} truncated articles to reclean"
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
    # No-op: we can't restore the old LLM-generated clean_content
  end
end
