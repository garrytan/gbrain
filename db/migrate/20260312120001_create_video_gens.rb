# frozen_string_literal: true

class CreateVideoGens < ActiveRecord::Migration[8.0]
  def change
    create_table :video_gens do |t|
      t.string :topic, null: false
      t.text :instructions, null: false
      t.text :source_urls, array: true, default: []
      t.references :created_by, null: false, foreign_key: { to_table: :users }

      # Pipeline status
      #   pending → processing_urls → transcribing → researching → scripting
      #   → mosaic_queued → mosaic_processing → completed / failed
      t.string :status, null: false, default: "pending"

      # Mosaic tile toggles
      t.boolean :use_rough_cut, null: false, default: false
      t.boolean :use_captions, null: false, default: false

      # AI outputs
      t.jsonb :research_output, default: {}
      t.jsonb :video_script, default: {}
      t.text :script_prompt

      # Mosaic integration
      t.string :mosaic_agent_id
      t.string :mosaic_run_id
      t.jsonb :mosaic_metadata, default: {}

      # Review
      t.string :review_status, null: false, default: "pending"
      t.references :reviewed_by, foreign_key: { to_table: :users }
      t.datetime :reviewed_at

      # Error tracking
      t.text :last_error
      t.integer :error_count, null: false, default: 0
      t.string :async_job_type
      t.datetime :async_job_started_at

      t.timestamps
    end

    add_index :video_gens, :status
    add_index :video_gens, :mosaic_run_id, unique: true, where: "mosaic_run_id IS NOT NULL"

    create_table :video_gen_sources do |t|
      t.references :video_gen, null: false, foreign_key: true
      t.references :content_media, null: false, foreign_key: true
      t.references :content_source, foreign_key: true
      t.string :role, null: false, default: "input"

      t.timestamps
    end

    add_index :video_gen_sources, [:video_gen_id, :content_media_id, :role], unique: true, name: "idx_vgs_unique"
  end
end
