# Full-text search on content_sources using PostgreSQL tsvector/tsquery.
#
# Search vector weights:
#   A = title (highest relevance)
#   B = generated_summary
#
# Mirrors the pattern in AddSearchToPosts.
class AddSearchToContentSources < ActiveRecord::Migration[8.1]
  def up
    add_column :content_sources, :search_vector, :tsvector

    execute <<~SQL
      CREATE FUNCTION content_sources_build_search_vector(cs content_sources) RETURNS tsvector AS $$
      BEGIN
        RETURN
          setweight(to_tsvector('english', coalesce(cs.title, '')), 'A') ||
          setweight(to_tsvector('english', coalesce(cs.generated_summary, '')), 'B');
      END
      $$ LANGUAGE plpgsql IMMUTABLE;
    SQL

    execute <<~SQL
      CREATE FUNCTION content_sources_search_vector_trigger() RETURNS trigger AS $$
      BEGIN
        NEW.search_vector := content_sources_build_search_vector(NEW);
        RETURN NEW;
      END
      $$ LANGUAGE plpgsql;
    SQL

    execute <<~SQL
      CREATE TRIGGER content_sources_search_vector_update
      BEFORE INSERT OR UPDATE OF title, generated_summary
      ON content_sources
      FOR EACH ROW EXECUTE FUNCTION content_sources_search_vector_trigger();
    SQL

    add_index :content_sources, :search_vector, using: :gin, name: "index_content_sources_on_search_vector"

    execute "UPDATE content_sources SET search_vector = content_sources_build_search_vector(content_sources.*)"
  end

  def down
    execute "DROP TRIGGER IF EXISTS content_sources_search_vector_update ON content_sources"
    execute "DROP FUNCTION IF EXISTS content_sources_search_vector_trigger()"
    execute "DROP FUNCTION IF EXISTS content_sources_build_search_vector(content_sources)"
    remove_index :content_sources, name: "index_content_sources_on_search_vector", if_exists: true
    remove_column :content_sources, :search_vector
  end
end
