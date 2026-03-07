class AddDraftReviewerIdsToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :draft_reviewer_ids, :jsonb, default: []

    # Seed existing draft posts with their current reviewer IDs
    reversible do |dir|
      dir.up do
        execute <<~SQL
          UPDATE posts
          SET draft_reviewer_ids = (
            SELECT COALESCE(jsonb_agg(DISTINCT dc.user_id), '[]'::jsonb)
            FROM draft_comments dc
            WHERE dc.post_id = posts.id AND dc.user_id IS NOT NULL
          )
          WHERE id IN (SELECT DISTINCT post_id FROM draft_comments)
        SQL
      end
    end
  end
end
