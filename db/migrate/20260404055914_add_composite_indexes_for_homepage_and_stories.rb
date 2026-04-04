class AddCompositeIndexesForHomepageAndStories < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def change
    # Homepage: Post.published.where(newsroom: X).newest_first
    add_index :posts, [:newsroom_id, :status, :display_date],
      order: { display_date: :desc },
      algorithm: :concurrently,
      name: "idx_posts_newsroom_status_display_date",
      if_not_exists: true

    # Stories index: Story.published.by_latest
    add_index :stories, [:status, :latest_post_at],
      order: { latest_post_at: :desc },
      algorithm: :concurrently,
      name: "idx_stories_status_latest_post_at",
      if_not_exists: true
  end
end
