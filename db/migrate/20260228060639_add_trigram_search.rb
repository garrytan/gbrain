# Enable pg_trgm for typo-tolerant search fallback.
#
# Adds a GIN trigram index on posts.title so the % (similarity) operator
# can find fuzzy matches when tsvector keyword search returns too few results.
#
# Fallback chain: keyword → trigram → semantic (RAG)
#
class AddTrigramSearch < ActiveRecord::Migration[8.1]
  def up
    execute "CREATE EXTENSION IF NOT EXISTS pg_trgm"
    add_index :posts, :title, using: :gin, opclass: :gin_trgm_ops, name: "index_posts_on_title_trigram"
  end

  def down
    remove_index :posts, name: "index_posts_on_title_trigram", if_exists: true
    execute "DROP EXTENSION IF EXISTS pg_trgm"
  end
end
