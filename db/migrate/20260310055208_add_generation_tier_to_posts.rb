class AddGenerationTierToPosts < ActiveRecord::Migration[8.1]
  def up
    add_column :posts, :generation_tier, :string
    add_index :posts, :generation_tier

    # Backfill from processing_runs metadata
    Post.includes(:processing_runs).find_each do |post|
      tier = post.compute_generation_tier
      post.update_column(:generation_tier, tier) if tier
    end
  end

  def down
    remove_column :posts, :generation_tier
  end
end
