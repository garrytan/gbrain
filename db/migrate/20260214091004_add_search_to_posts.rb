# Full-text search on posts using PostgreSQL tsvector/tsquery.
#
# Search vector weights:
#   A = title (highest relevance)
#   B = subtitle, tldr
#   C = body
#   D = call_to_action
#
# Architecture:
#   posts_build_search_vector(posts) ← single source of truth
#         │
#         ├── called by trigger on INSERT/UPDATE of title, subtitle, structured_content
#         └── called by backfill UPDATE below
#
class AddSearchToPosts < ActiveRecord::Migration[8.1]
  def up
    add_column :posts, :search_vector, :tsvector

    # Reusable SQL function — single source of truth for tsvector weights.
    # Both the trigger and backfill call this, so weights are defined once.
    execute <<~SQL
      CREATE FUNCTION posts_build_search_vector(p posts) RETURNS tsvector AS $$
      BEGIN
        RETURN
          setweight(to_tsvector('english', coalesce(p.title, '')), 'A') ||
          setweight(to_tsvector('english', coalesce(p.subtitle, '')), 'B') ||
          setweight(to_tsvector('english', coalesce(p.structured_content->>'tldr', '')), 'B') ||
          setweight(to_tsvector('english', coalesce(p.structured_content->>'body', '')), 'C') ||
          setweight(to_tsvector('english', coalesce(p.structured_content->>'call_to_action', '')), 'D');
      END
      $$ LANGUAGE plpgsql IMMUTABLE;
    SQL

    # Trigger keeps search_vector in sync on every write.
    execute <<~SQL
      CREATE FUNCTION posts_search_vector_trigger() RETURNS trigger AS $$
      BEGIN
        NEW.search_vector := posts_build_search_vector(NEW);
        RETURN NEW;
      END
      $$ LANGUAGE plpgsql;
    SQL

    execute <<~SQL
      CREATE TRIGGER posts_search_vector_update
      BEFORE INSERT OR UPDATE OF title, subtitle, structured_content
      ON posts
      FOR EACH ROW EXECUTE FUNCTION posts_search_vector_trigger();
    SQL

    # GIN index for fast tsvector lookup.
    add_index :posts, :search_vector, using: :gin, name: "index_posts_on_search_vector"

    # Backfill existing rows using the same function.
    execute "UPDATE posts SET search_vector = posts_build_search_vector(posts.*)"
  end

  def down
    execute "DROP TRIGGER IF EXISTS posts_search_vector_update ON posts"
    execute "DROP FUNCTION IF EXISTS posts_search_vector_trigger()"
    execute "DROP FUNCTION IF EXISTS posts_build_search_vector(posts)"
    remove_index :posts, name: "index_posts_on_search_vector", if_exists: true
    remove_column :posts, :search_vector
  end
end
