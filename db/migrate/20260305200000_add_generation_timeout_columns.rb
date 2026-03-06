class AddGenerationTimeoutColumns < ActiveRecord::Migration[8.1]
  def change
    # Dedicated timestamp for timeout detection (updated_at is fragile — any update! resets clock)
    add_column :events, :generation_started_at, :datetime
    add_column :stories, :generation_started_at, :datetime
    add_column :x_threads, :generation_started_at, :datetime

    # Election enrichment (bios/summaries) — currently fire-and-forget
    add_column :elections, :enrichment_status, :string, default: "idle"
    add_column :elections, :enrichment_progress, :string
    add_column :elections, :enrichment_started_at, :datetime

    # Channel summary regeneration — currently fire-and-forget
    add_column :channels, :summary_generation_status, :string, default: "idle"
    add_column :channels, :summary_generation_started_at, :datetime

    # ContentMedia analyze/reprocess — currently fire-and-forget
    add_column :content_media, :analysis_status, :string, default: "idle"
    add_column :content_media, :analysis_started_at, :datetime

    # Indexes for StuckJobsController queries
    add_index :elections, :enrichment_status
    add_index :channels, :summary_generation_status
    add_index :content_media, :analysis_status
  end
end
