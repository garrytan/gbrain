# frozen_string_literal: true

class CreateWritingVoices < ActiveRecord::Migration[8.1]
  def change
    create_table :writing_voices do |t|
      t.references :user, null: false, foreign_key: true
      t.string :name, null: false
      t.boolean :is_primary, default: false, null: false
      t.string :status, null: false, default: "draft" # draft | extracting | active | archived
      t.jsonb :voice_dna, default: {}          # structured voice profile (core_energy, tonal_signature, rhythm)
      t.jsonb :channel_voices, default: {}     # { post: "...", email: "...", chat: "..." }
      t.jsonb :banned_phrases, default: []     # merged with universal BANNED_PHRASES at runtime
      t.jsonb :banned_vocabulary, default: []
      t.jsonb :vocabulary_rules, default: {}
      t.jsonb :voice_trait_schema, default: {} # sounds_like schema equivalent
      t.text :voice_guide                      # prose voice guide (main prompt text)
      t.text :edge_case_guidance
      t.references :extraction_bundle, foreign_key: { to_table: :content_bundles }, null: true

      t.timestamps
    end

    # Ensure only one primary voice per user
    add_index :writing_voices, [:user_id, :is_primary],
              unique: true,
              where: "is_primary = true",
              name: "index_writing_voices_on_user_primary"

    add_index :writing_voices, [:user_id, :status]
  end
end
