# frozen_string_literal: true

class CreateVoiceLabRuns < ActiveRecord::Migration[8.1]
  def change
    create_table :voice_lab_runs do |t|
      t.references :user, null: false, foreign_key: true
      t.references :writing_voice, null: false, foreign_key: true
      t.references :writing_context, foreign_key: true, null: true
      t.references :content_bundle, foreign_key: true, null: true
      t.text :concept
      t.string :model_tier, null: false         # fast | standard | full
      t.string :output_title
      t.text :output_body
      t.jsonb :scores, default: {}              # VoiceJudge rubric scores
      t.integer :generation_time_ms
      t.integer :token_count
      t.decimal :estimated_cost, precision: 8, scale: 4
      t.string :model_id                        # exact model used

      t.timestamps
    end

    add_index :voice_lab_runs, [:writing_voice_id, :created_at]
  end
end
