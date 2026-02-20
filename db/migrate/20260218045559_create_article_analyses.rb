class CreateArticleAnalyses < ActiveRecord::Migration[8.1]
  def change
    create_table :article_analyses do |t|
      t.references :content_source, null: false, foreign_key: true, index: false
      t.references :publication, null: true, foreign_key: true

      # Classification (from Haiku extraction pass)
      t.string :article_type  # news, opinion, analysis, editorial, advocacy

      # Scores (from Sonnet judgment pass)
      t.integer :bias_score     # -100 to 100, political direction
      t.integer :quality_score  # 0 to 100, journalistic rigor
      t.text :bias_reasoning

      # Structured analysis (JSONB)
      t.jsonb :logical_fallacies, default: []       # [{type, evidence, explanation}]
      t.jsonb :loaded_language, default: []          # [{phrase, neutral_alternative, context}]
      t.jsonb :sourcing_analysis, default: {}        # {quoted_sources: [], missing_perspectives: [], one_sided: bool}
      t.jsonb :unsubstantiated_claims, default: []   # [{claim, context, claim_type}]
      t.jsonb :framing_analysis, default: {}         # {frame_description, alternative_frames: [], headline_vs_content}
      t.jsonb :key_concerns, default: []             # top 3 findings as strings

      # Metadata
      t.string :model_used
      t.string :status, null: false, default: "pending"
      t.text :last_error
      t.integer :input_token_count
      t.integer :output_token_count

      t.timestamps
    end

    add_index :article_analyses, :content_source_id, unique: true
    add_index :article_analyses, [:publication_id, :status]
    add_index :article_analyses, :status
  end
end
