# frozen_string_literal: true

class AddWriterIdentityAndSourceSelection < ActiveRecord::Migration[8.0]
  def change
    # Writer identity + discovery on writing_voices
    change_table :writing_voices, bulk: true do |t|
      t.string :writer_name
      t.jsonb :writer_aliases, default: []
      t.string :writer_x_username
      t.text :synthesis_instructions
      t.string :discovery_status
      t.jsonb :discovery_results
    end

    # Source inclusion toggle on content_bundle_items
    add_column :content_bundle_items, :included, :boolean, default: true, null: false
  end
end
