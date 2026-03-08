# frozen_string_literal: true

# paper_trail versions table for WritingVoice and WritingContext audit trail
class CreateVersions < ActiveRecord::Migration[8.1]
  def change
    create_table :versions do |t|
      t.string :item_type, null: false
      t.bigint :item_id, null: false
      t.string :event, null: false
      t.string :whodunnit
      t.jsonb :object            # previous state
      t.jsonb :object_changes    # diff of changes
      t.datetime :created_at
    end

    add_index :versions, [:item_type, :item_id]
  end
end
