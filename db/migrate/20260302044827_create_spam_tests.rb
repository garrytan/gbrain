class CreateSpamTests < ActiveRecord::Migration[8.1]
  def change
    create_table :spam_tests do |t|
      t.string :mailreach_test_id
      t.string :status
      t.decimal :inbox_rate
      t.decimal :spam_rate
      t.decimal :missing_rate
      t.jsonb :results_json
      t.text :error_message
      t.bigint :triggered_by_id
      t.datetime :tested_at

      t.timestamps
    end

    add_index :spam_tests, :mailreach_test_id, unique: true
    add_index :spam_tests, :status
    add_foreign_key :spam_tests, :users, column: :triggered_by_id
  end
end
