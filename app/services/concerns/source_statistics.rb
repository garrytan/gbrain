# frozen_string_literal: true

# Shared statistics calculation for post generation services
# Used by: PostResearchService, PostPromptBuilder
#
# Calculates word counts, article presence, and thread length
# from bundles and their content sources.
module SourceStatistics
  extend ActiveSupport::Concern

  # Calculate statistics from a collection of bundles
  # Returns: { total_words:, has_article:, article_words:, thread_length: }
  def calculate_source_stats_for_bundles(bundles)
    total_words = 0
    article_words = 0
    has_article = false
    thread_length = 0

    bundles.each do |bundle|
      bundle.content_sources.each do |source|
        content = source.raw_content.to_s
        total_words += content.split.length

        if source.source_type == "tweet"
          thread_length += 1
        end

        source.linked_articles.each do |article|
          has_article = true
          article_content = article.clean_content.presence || article.raw_content.to_s
          article_words += article_content.split.length
          total_words += article_content.split.length
        end
      end
    end

    {
      total_words: total_words,
      has_article: has_article,
      article_words: article_words,
      thread_length: thread_length
    }
  end

  # Calculate statistics from a single bundle
  def calculate_source_stats_for_bundle(bundle)
    calculate_source_stats_for_bundles([bundle])
  end
end
