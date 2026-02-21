# frozen_string_literal: true

namespace :eval do
  desc "Export a ContentBundle as a JSON fixture for eval tests"
  task :export_fixture, [:bundle_id, :fixture_name] => :environment do |_t, args|
    bundle_id = args[:bundle_id]&.to_i
    fixture_name = args[:fixture_name]

    unless bundle_id && fixture_name
      puts "Usage: bin/rails \"eval:export_fixture[BUNDLE_ID,fixture_name]\""
      puts "Example: bin/rails \"eval:export_fixture[9516,bundle_asian_american]\""
      exit 1
    end

    # Limits to keep fixture files reasonable (<1MB)
    max_images_per_source = 5
    max_raw_content_words = 10_000  # Truncate massive PDFs

    bundle = ContentBundle.find(bundle_id)
    items = bundle.content_bundle_items.includes(content_source: [:content_media, :linked_articles]).order(:position)

    content_sources = []
    linked_articles = []
    images = []

    items.each do |item|
      source = item.content_source
      next unless source

      # For PDF documents with summaries, skip raw_content entirely (can be 50K+ chars)
      raw_content = source.raw_content
      if source.source_type == "pdf_document" && source.generated_summary.present?
        raw_content = nil  # Summary is sufficient for eval
      elsif raw_content.present? && raw_content.split.length > max_raw_content_words
        words = raw_content.split
        raw_content = words.first(max_raw_content_words).join(" ") + "\n\n[TRUNCATED - original #{words.length} words]"
      end

      # Strip oversized metadata (PDF page OCR data can be 12MB+)
      metadata = source.metadata
      if metadata.present? && JSON.generate(metadata).length > 50_000
        metadata = metadata.slice("author_username", "public_metrics", "referenced_tweets", "page_count")
        metadata["_note"] = "metadata truncated for fixture size"
      end

      source_data = {
        role: item.role,
        source_type: source.source_type,
        source_url: source.source_url,
        raw_content: raw_content,
        title: source.title,
        author: source.author,
        conversation_id: source.conversation_id,
        thread_position: source.thread_position,
        metadata: metadata
      }

      # Include summary if available (preferred over raw_content for large docs)
      source_data[:generated_summary] = source.generated_summary if source.generated_summary.present?
      source_data[:clean_content] = source.clean_content if source.clean_content.present?
      source_data[:author_expertise] = source.author_expertise if source.author_expertise.present?
      source_data[:publication_type] = source.publication_type if source.publication_type.present?

      content_sources << source_data

      # Collect linked articles
      source.linked_articles.each do |article|
        article_raw = article.raw_content
        if article_raw.present? && article_raw.split.length > max_raw_content_words
          words = article_raw.split
          article_raw = words.first(max_raw_content_words).join(" ") + "\n\n[TRUNCATED - original #{words.length} words]"
        end

        article_metadata = article.metadata
        if article_metadata.present? && JSON.generate(article_metadata).length > 50_000
          article_metadata = article_metadata.slice("author_username", "public_metrics", "page_count")
          article_metadata["_note"] = "metadata truncated for fixture size"
        end

        article_data = {
          parent_source_url: source.source_url,
          source_type: article.source_type,
          source_url: article.source_url,
          raw_content: article_raw,
          title: article.title,
          author: article.author,
          metadata: article_metadata
        }
        article_data[:generated_summary] = article.generated_summary if article.generated_summary.present?
        article_data[:clean_content] = article.clean_content if article.clean_content.present?
        article_data[:author_expertise] = article.author_expertise if article.author_expertise.present?
        article_data[:publication_type] = article.publication_type if article.publication_type.present?
        article_data[:affinity_score] = article.affinity_score if article.affinity_score.present?
        linked_articles << article_data
      end

      # Collect images (limited per source)
      source_images = source.content_media.select { |m| m.photo? || m.pdf_chart? }
      source_images.first(max_images_per_source).each do |media|
        image_data = {
          source_url: source.source_url,
          media_type: media.media_type,
          original_url: media.original_url,
          visual_description: media.visual_description,
          extracted_text: media.extracted_text,
          metadata: media.metadata
        }
        images << image_data
      end
    end

    fixture = {
      bundle: {
        id: bundle.id,
        bundle_type: bundle.bundle_type,
        feed_eligible: bundle.feed_eligible,
        post_worthy: bundle.respond_to?(:post_worthy) ? bundle.post_worthy : true
      },
      content_sources: content_sources,
      linked_articles: linked_articles,
      images: images
    }

    output_path = Rails.root.join("test/evals/fixtures/#{fixture_name}.json")
    File.write(output_path, JSON.pretty_generate(fixture))

    total_words = content_sources.sum { |s| (s[:raw_content] || "").split.length }
    puts "✓ Exported bundle #{bundle_id} to #{output_path}"
    puts "  #{content_sources.length} sources, #{linked_articles.length} linked articles, #{images.length} images"
    puts "  Total words: ~#{total_words}"
    puts "  File size: #{(File.size(output_path) / 1024.0).round(1)} KB"
  end
end
