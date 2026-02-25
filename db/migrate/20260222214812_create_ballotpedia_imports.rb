class CreateBallotpediaImports < ActiveRecord::Migration[8.1]
  def change
    create_table :ballotpedia_imports do |t|
      t.references :user, null: false, foreign_key: true
      t.string :status, null: false, default: "pending"
      t.text :urls, array: true, default: []
      t.jsonb :results, null: false, default: []
      t.integer :races_created, null: false, default: 0
      t.integer :candidates_created, null: false, default: 0
      t.datetime :started_at
      t.datetime :completed_at
      t.integer :duration_ms
      t.text :error_message

      t.timestamps
    end

    add_index :ballotpedia_imports, :status
  end
end
