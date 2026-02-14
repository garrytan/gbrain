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
class SearchService
  MAX_RESULTS = 20
  TYPEAHEAD_LIMIT = 6

  def initialize(query, limit: MAX_RESULTS, typeahead: false)
    @raw_query = query.to_s.strip
    @limit = typeahead ? TYPEAHEAD_LIMIT : limit
    @typeahead = typeahead
  end

  def call
    return [] if @raw_query.blank?

    results = execute_search
    results.map { |row| normalize_result(row) }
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
