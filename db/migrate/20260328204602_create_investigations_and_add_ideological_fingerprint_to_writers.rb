class CreateInvestigationsAndAddIdeologicalFingerprintToWriters < ActiveRecord::Migration[8.1]
  def change
    create_table :investigations do |t|
      t.references :writer, foreign_key: true
      t.references :publication, foreign_key: true
      t.references :created_by, foreign_key: { to_table: :users }
      t.string :title, null: false
      t.string :status, null: false, default: "draft" # draft → collecting → diarizing → synthesizing → complete
      t.jsonb :hypotheses, default: []                 # ["anti-Asian bias", "anti-meritocracy"]
      t.jsonb :diary, default: []                      # [{title, url, date, evidence_for, evidence_against, ...}]
      t.text :report                                   # Synthesized internal report (markdown)
      t.text :public_report                            # Human-curated public version
      t.jsonb :metadata, default: {}                   # {corpus_stats, cost, timing}
      t.string :session_id                             # GL_SESSION ID for audit trail
      t.timestamps
    end

    add_index :investigations, :status
    add_index :investigations, :session_id

    add_column :writers, :ideological_fingerprint, :jsonb, default: {}
    # {equity_vs_merit, collective_vs_individual, institutional_vs_personal, structural_vs_agency}
    # Each axis is a float from -1.0 (first) to +1.0 (second), updated incrementally
  end
end
