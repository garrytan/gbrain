class AddDegradationTrackingToXPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :x_posts, :degraded_reason, :string      # "timeout", "crawl_failures", "transcription_failed"
    add_column :x_posts, :degraded_details, :jsonb, default: {}  # { urls: [...], media: [...] }
    add_column :x_posts, :can_retry, :boolean, default: false    # User can trigger retry?
    add_index :x_posts, :degraded_reason
  end
end
