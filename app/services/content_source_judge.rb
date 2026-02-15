# Provides batch queries for RAG worthiness statistics and operations.
#
# Worthiness is now materialized on ContentSource.garrylist_worthy.
# For single-source checks, use ContentSource#garrylist_worthy? directly.
#
# Usage:
#   ContentSourceJudge.worthy_source_ids         # Get all worthy IDs (efficient)
#   ContentSourceJudge.worthy_sources            # Get scope of worthy sources
#   ContentSourceJudge.sources_needing_chunks    # Worthy sources without chunks
#   ContentSourceJudge.sources_with_orphaned_chunks  # Unworthy sources with chunks
#
class ContentSourceJudge
  class << self
    # Get all worthy ContentSource IDs (efficient batch query)
    def worthy_source_ids
      ContentSource
        .where(garrylist_worthy: true)
        .pluck(:id)
    end

    # Get a scope of all worthy ContentSources
    def worthy_sources
      ContentSource.where(garrylist_worthy: true)
    end

    # Sources needing chunks: worthy, has content, no chunks yet.
    # Uses raw_content presence (not crawl_status) because tweets get
    # raw_content directly from X API without going through the crawl pipeline.
    def sources_needing_chunks
      ContentSource
        .where(garrylist_worthy: true)
        .where.not(source_type: :blog_post)
        .where.not(raw_content: [nil, ""])
        .left_joins(:content_chunks)
        .where(content_chunks: { id: nil })
        .distinct
    end

    # Non-worthy sources that have chunks (need cleanup)
    def sources_with_orphaned_chunks
      blog_post_ids = ContentSource.where(source_type: :blog_post).pluck(:id)
      chunked_ids = ContentChunk.distinct.pluck(:content_source_id)
      worthy_ids = worthy_source_ids
      orphaned_ids = chunked_ids - worthy_ids - blog_post_ids
      ContentSource.where(id: orphaned_ids)
    end
  end
end
