# Full-text search across published posts using PostgreSQL tsvector/tsquery.
#
# Query modes:
#   typeahead=false → websearch_to_tsquery (phrases, negation, safe input handling)
#   typeahead=true  → plainto_tsquery → append :* to last lexeme (prefix matching)
#
# Ranking:
#   ts_rank(search_vector, query)   ← base relevance from tsvector weights
#   + view_count_7d / 1000.0        ← popularity boost (subtle)
#   + recency boost                 ← +2 for posts from last 7 days
#
# Trigram fallback (non-typeahead only):
#   When tsvector returns < 3 results, tries pg_trgm similarity on title
#   to catch typos (e.g. "houing" → "housing").
#
# Semantic fallback (semantic: true, non-typeahead only):
#   When tsvector + trigram still < 3 results, supplements with RAG vector
#   search across blog_post ContentSources.
#
# Fallback chain:
#   keyword ──► results < 3? ──no──► return
#                  │yes
#                  ▼
#              trigram ──► results < 3? ──no──► return
#                              │yes
#                              ▼
#                         semantic (RAG)
#
class SearchService
  MAX_RESULTS = 20
  TYPEAHEAD_LIMIT = 6
  SEMANTIC_THRESHOLD = 3

  # outlet: filters results to that outlet's newsroom. Defaults to
  # Current.outlet (set per-request by ApplicationController). Pass an
  # outlet explicitly in jobs / admin tools / cross-outlet contexts.
  def initialize(query, limit: MAX_RESULTS, typeahead: false, semantic: false, outlet: Current.outlet)
    @raw_query = query.to_s.strip
    @limit = typeahead ? TYPEAHEAD_LIMIT : limit
    @typeahead = typeahead
    @semantic = semantic && !typeahead
    raise ArgumentError, "SearchService requires an outlet (Current.outlet is nil)" unless outlet
    @newsroom_id = outlet.newsroom.id
  end

  def call
    return [] if @raw_query.blank?

    results = execute_search
    normalized = results.map { |row| normalize_result(row) }

    if !@typeahead && normalized.length < SEMANTIC_THRESHOLD
      normalized = trigram_supplement(normalized)
    end

    if @semantic && normalized.length < SEMANTIC_THRESHOLD
      normalized = semantic_supplement(normalized)
    end

    normalized
  end

  private

  def execute_search
    tsquery_sql = build_tsquery_sql
    quoted_query = ActiveRecord::Base.connection.quote(@raw_query)

    sql = <<~SQL
      SELECT p.id,
             p.title,
             p.subtitle,
             ps.slug,
             p.display_date,
             ts_rank(p.search_vector, #{tsquery_sql}) +
               COALESCE(p.view_count_7d, 0) / 1000.0 +
               CASE WHEN p.display_date > NOW() - INTERVAL '7 days' THEN 0.2 ELSE 0 END
               AS relevance
      FROM posts p
      LEFT JOIN permaslugs ps ON ps.post_id = p.id AND ps.\"primary\" = true
      WHERE p.search_vector @@ #{tsquery_sql}
        AND p.status = 'published'
        AND p.newsroom_id = #{@newsroom_id.to_i}
      ORDER BY relevance DESC
      LIMIT #{@limit.to_i}
    SQL

    ActiveRecord::Base.connection.select_all(sql).to_a
  end

  # Typeahead: plainto_tsquery → cast to text → append :* to last lexeme.
  # Normal:   websearch_to_tsquery handles phrases, negation, special chars safely.
  def build_tsquery_sql
    quoted = ActiveRecord::Base.connection.quote(@raw_query)

    if @typeahead
      # plainto_tsquery safely handles any input, then we append :* for prefix matching.
      # Cast to text, regex-replace the last word boundary to add :*, cast back.
      "to_tsquery('english', regexp_replace(plainto_tsquery('english', #{quoted})::text, E'(\\\\w+)$', E'\\\\1:*')::text)"
    else
      "websearch_to_tsquery('english', #{quoted})"
    end
  end

  # Supplement keyword results with trigram similarity on title.
  # Catches typos like "housin" → "housing" using pg_trgm's word_similarity.
  # Uses word_similarity (not similarity) because it matches the query against
  # the best substring of the title — essential when titles are long and the
  # query is a single misspelled word.
  def trigram_supplement(keyword_results)
    existing_ids = Set.new(keyword_results.map { |r| r[:id] })
    quoted = ActiveRecord::Base.connection.quote(@raw_query)

    sql = <<~SQL
      SELECT p.id, p.title, p.subtitle, ps.slug, p.display_date,
             word_similarity(#{quoted}, p.title) AS relevance
      FROM posts p
      LEFT JOIN permaslugs ps ON ps.post_id = p.id AND ps."primary" = true
      WHERE p.status = 'published'
        AND p.newsroom_id = #{@newsroom_id.to_i}
        AND #{quoted} <% p.title
      ORDER BY relevance DESC
      LIMIT #{@limit.to_i}
    SQL

    ActiveRecord::Base.connection.select_all(sql).to_a.each do |row|
      next if existing_ids.include?(row["id"])
      existing_ids << row["id"]
      keyword_results << normalize_result(row)
      break if keyword_results.length >= @limit
    end

    keyword_results
  end

  # Supplement keyword results with semantic (vector) search across blog posts.
  # Appends new posts after keyword results, deduped by post ID. Newsroom-scoped
  # so RA semantic search isn't ranked against GL blog corpus (and vice versa).
  def semantic_supplement(keyword_results)
    blog_scope = ContentSource.where(source_type: "blog_post", newsroom_id: @newsroom_id)
    # Pass newsroom: explicitly even though blog_scope is pre-filtered. Belt
    # and suspenders: if a future refactor unsets the scope, the kwarg keeps
    # us from sliding back to a global semantic search.
    chunks = ContentChunk.search(@raw_query, limit: @limit, source_scope: blog_scope, newsroom: @newsroom_id)
    return keyword_results if chunks.empty?

    existing_post_ids = Set.new(keyword_results.map { |r| r[:id] })

    chunks.each do |chunk|
      post_id = chunk.content_source.metadata&.dig("post_id")
      next unless post_id
      next if existing_post_ids.include?(post_id)

      post = Post.published.where(newsroom_id: @newsroom_id).find_by(id: post_id)
      next unless post

      existing_post_ids << post.id
      keyword_results << {
        id: post.id,
        title: post.title,
        snippet: post.subtitle.to_s.truncate(200),
        slug: post.slug || post.id.to_s,
        relevance: 0.0,
        display_date: post.display_date
      }

      break if keyword_results.length >= @limit
    end

    keyword_results
  end

  def normalize_result(row)
    {
      id: row["id"],
      title: row["title"],
      snippet: row["subtitle"].to_s.truncate(200),
      slug: row["slug"] || row["id"].to_s,
      relevance: row["relevance"].to_f,
      display_date: row["display_date"]
    }
  end
end
