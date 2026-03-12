# frozen_string_literal: true

class AddEvalColumnsToVoiceLabRuns < ActiveRecord::Migration[8.0]
  def change
    change_table :voice_lab_runs, bulk: true do |t|
      t.string :status, default: "pending", null: false
      t.string :run_type, default: "sample", null: false
      t.string :channel, default: "post", null: false
      t.references :target_user, foreign_key: { to_table: :users }, null: true
      t.string :eval_suite
      t.string :eval_tier
      t.string :eval_label
      t.text :generation_prompt
      t.text :generation_response
      t.text :error_message
      t.timestamp :started_at
      t.timestamp :completed_at
    end

    add_index :voice_lab_runs, :status
    add_index :voice_lab_runs, :run_type
  end
end
