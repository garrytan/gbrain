module ChatTools
  class SearchKnowledgeTool < BaseTool
    include CitableResult

    # Thread-local storage for tracking cited sources during a request
    # Maps citation numbers (1, 2, 3...) to source IDs across all searches
    def self.citation_map
      Thread.current[:chat_citation_map] ||= {}
    end

    def self.cited_source_ids
      # Return source IDs in citation number order
      citation_map.sort_by { |num, _| num }.map { |_, id| id }
    end

    def self.clear_cited_sources!
      Thread.current[:chat_citation_map] = {}
      Thread.current[:chat_next_citation_num] = 1
    end

    def self.next_citation_number
      Thread.current[:chat_next_citation_num] ||= 1
    end

    def self.increment_citation_number!
      Thread.current[:chat_next_citation_num] = next_citation_number + 1
    end

    def self.add_cited_source(source_id)
      num = next_citation_number
      citation_map[num] = source_id.to_i
      increment_citation_number!
      num
    end

    def self.name
      "search_knowledge"
    end

    def self.description
      "Search Garry's List knowledge base including Garry Tan's tweets, GrowSF articles, policy analysis, and endorsement reasoning. Use this when you need background on issues, policies, Garry's recent takes, or supporting context for answering questions."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to search for (e.g., 'housing policy', 'crime statistics', 'Matt Dorsey record')"
          },
          limit: {
            type: "integer",
            description: "Number of results to return (1-10, default 5)"
          },
          source_type: {
            type: "string",
            enum: %w[tweet article blog_post pdf_document youtube_video],
            description: "Filter to specific content type (e.g., 'blog_post' for Garry's List articles, 'article' for news). Optional."
          },
          channel: {
            type: "string",
            description: "Filter to a topic channel (e.g., 'housing', 'crime', 'education'). Optional."
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)
      source_type = input["source_type"] || input[:source_type]
      channel_name = input["channel"] || input[:channel]

      return "Please provide a search query." if query.blank?

      # Build source_scope from filters
      source_scope = build_source_scope(source_type, channel_name)

      # Use expanded search (multi-query) when enabled, otherwise standard hybrid
      chunks = if AppConstants.rag_multi_query_enabled
        ContentChunk.expanded_hybrid_search(query, limit: limit, source_scope: source_scope, user: user, newsroom: newsroom)
      else
        ContentChunk.hybrid_search(query, limit: limit, source_scope: source_scope, user: user, newsroom: newsroom)
      end

      # LLM reranking when enabled
      if AppConstants.rag_reranking_enabled && chunks.size > 1
        chunks = ChunkRerankingService.rerank(query, chunks)
      end

      if chunks.empty?
        return "No relevant content found in the knowledge base for: \"#{query}\""
      end

      # Group chunks by source, preserving order of first appearance
      sources_with_chunks = {}
      chunks.each do |chunk|
        source = chunk.content_source
        sources_with_chunks[source.id] ||= { source: source, chunks: [] }
        sources_with_chunks[source.id][:chunks] << chunk
      end

      # Citations API path: return document blocks for automatic citation generation
      if AppConstants.citations_enabled?
        return format_as_documents(sources_with_chunks)
      end

      # Legacy path: formatted text with [N] citation markers
      # Assign global citation numbers (continuous across multiple searches)
      # This ensures [1] always means the same source across the whole response
      sources_with_citations = sources_with_chunks.values.map do |data|
        citation_num = self.class.add_cited_source(data[:source].id)
        data.merge(citation_num: citation_num)
      end

      # Format results grouped by source with their global citation numbers and embed hints
      results = sources_with_citations.map do |data|
        source = data[:source]

        content = if source.tweet?
          # Check for bundle context (thread/quote context)
          bundle = ContentBundle.for_tweet(source)

          if bundle && bundle.has_context?
            # Return full bundle context for tweets with threads/quotes
            bundle.formatted_context_for_ai
          else
            # Simple tweet - just return chunks
            data[:chunks].map(&:chunk_text).join("\n\n")
          end
        else
          # Non-tweet sources - standard chunk behavior
          data[:chunks].map(&:chunk_text).join("\n\n")
        end

        # Build embed hint based on source type and any media from chunks
        embed_hint = build_embed_hint(source, data[:chunks])

        affinity_score = source.affinity_score || source.inherited_affinity_score
        affinity_info = ContentSource.affinity_display(affinity_score)

        <<~RESULT
          **[#{data[:citation_num]}] #{source.title || 'Untitled'}** (#{source.source_type}) | #{affinity_info}
          #{content}
          #{embed_hint}
        RESULT
      end

      citation_guide = sources_with_citations.map do |data|
        "[#{data[:citation_num]}] = #{data[:source].title || 'Untitled'}"
      end.join(", ")

      <<~OUTPUT
        Found #{sources_with_citations.length} source(s) for "#{query}":

        #{results.join("\n---\n\n")}

        **To cite**: #{citation_guide}
      OUTPUT
    rescue => e
      Rails.logger.error("SearchKnowledgeTool error: #{e.message}")
      "Error searching knowledge base. Please try again."
    end

    private

    def format_as_documents(sources_with_chunks)
      sources_with_chunks.values.map do |data|
        source = data[:source]
        content_text = if source.tweet?
          bundle = ContentBundle.for_tweet(source)
          bundle&.has_context? ? bundle.formatted_context_for_ai : data[:chunks].map(&:chunk_text).join("\n\n")
        else
          data[:chunks].map(&:chunk_text).join("\n\n")
        end

        build_document_block(
          content: content_text,
          title: source.title,
          context_metadata: {
            source_id: source.id,
            type: source.source_type,
            affinity: ContentSource.affinity_display(source.affinity_score || source.inherited_affinity_score),
            url: source.source_url
          }
        )
      end
    end

    def build_source_scope(source_type, channel_name)
      return nil if source_type.blank? && channel_name.blank?

      scope = ContentSource.all
      scope = scope.where(source_type: source_type) if source_type.present?

      if channel_name.present?
        channel = Channel.find_for_issue(channel_name, newsroom: newsroom)
        if channel
          channel_source_ids = XPost.where(channel_id: channel.id)
            .where.not(content_source_id: nil)
            .select(:content_source_id)
          scope = scope.where(id: channel_source_ids)
        end
      end

      scope
    end

    def build_embed_hint(source, chunks = [])
      hints = []

      # If any chunk came from specific media (OCR'd photo/video), offer that embed
      media_ids = chunks.map(&:content_media_id).compact.uniq
      if media_ids.any?
        media_ids.each do |media_id|
          hints << "Media: {{media:#{media_id}}}"
        end
      end

      # Add source embed hint based on source type
      source_hint = case source.source_type
      when "tweet"
        tweet_url = source.source_url
        "Source: {{tweet:#{tweet_url}}}"
      when "youtube_video"
        video_id = source.youtube_video_id
        "Source: {{youtube:#{video_id}}}" if video_id.present?
      when "pdf_document"
        "Source: {{pdf:#{source.source_url}}}"
      when "article", "blog_post"
        has_image = source.content_media.photos.any? ||
                    source.metadata&.dig("ogImage").present? ||
                    source.metadata&.dig("og:image").present?
        image_note = has_image ? " | og:image available" : ""
        "Source: {{card:#{source.source_url}}}#{image_note}"
      end

      hints << source_hint if source_hint.present?

      # For backwards compatibility: if only source hint, use "Embed:" prefix
      # If both media and source, use the labeled format
      if hints.length == 1 && media_ids.empty?
        hints.first.sub(/^Source: /, "Embed: ")
      else
        hints.join("\n")
      end
    end
  end
end
