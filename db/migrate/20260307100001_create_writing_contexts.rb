# frozen_string_literal: true

class CreateWritingContexts < ActiveRecord::Migration[8.1]
  def change
    create_table :writing_contexts do |t|
      t.references :user, foreign_key: true, null: true    # null = global context
      t.references :writing_voice, foreign_key: true, null: true # null = any voice
      t.references :cloned_from, foreign_key: { to_table: :writing_contexts }, null: true
      t.string :name, null: false
      t.string :slug, null: false
      t.text :description
      t.jsonb :context_profile, default: {}
      t.text :context_instructions                          # the "Article Engine" prose block
      t.boolean :is_global, default: false, null: false
      t.integer :position, default: 0, null: false

      t.timestamps
    end

    add_index :writing_contexts, :slug, unique: true
    add_index :writing_contexts, [:user_id, :is_global]
  end
end
