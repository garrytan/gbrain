# Adds admin-editable outlet_mode to publications, controlling which
# analysis pipeline(s) fire for articles from this publication.
#
#   news        → classify each article individually (default)
#   commentary  → all articles → commentary pipeline only
#   dual        → all articles → both news + commentary pipelines
#
class AddOutletModeToPublications < ActiveRecord::Migration[8.0]
  def up
    add_column :publications, :outlet_mode, :string, default: "news"

    # Garry's List is a commentary-only publication (blog posts, not news)
    execute <<~SQL
      UPDATE publications SET outlet_mode = 'commentary'
      WHERE slug = 'garryslist-org'
    SQL
  end

  def down
    remove_column :publications, :outlet_mode
  end
end
