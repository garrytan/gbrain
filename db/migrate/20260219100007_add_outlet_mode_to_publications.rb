# Adds admin-editable outlet_mode to publications, controlling which
# analysis pipeline(s) fire for articles from this publication.
#
#   news        → classify each article individually (default)
#   commentary  → all articles → commentary pipeline only
#   dual        → all articles → both news + commentary pipelines
#
class AddOutletModeToPublications < ActiveRecord::Migration[8.0]
  def up
    # Column may already exist — added early in 100004 to satisfy AR validations.
    unless column_exists?(:publications, :outlet_mode)
      add_column :publications, :outlet_mode, :string, default: "news"
    end

    # Garry's List is a commentary-only publication (blog posts, not news).
    # Look up by root_url since slug may vary across instances.
    execute <<~SQL
      UPDATE publications SET outlet_mode = 'commentary'
      WHERE root_url LIKE '%garryslist.org%'
    SQL
  end

  def down
    remove_column :publications, :outlet_mode if column_exists?(:publications, :outlet_mode)
  end
end
