class CreateXThreads < ActiveRecord::Migration[8.1]
  def change
    create_table :x_threads do |t|
      t.references :post, null: false, foreign_key: true
      t.references :created_by, null: false, foreign_key: { to_table: :users }
      t.jsonb :tweets, null: false, default: []
      t.string :status, null: false, default: "draft"
      t.datetime :scheduled_at
      t.datetime :posted_at
      t.text :direction
      t.text :generation_prompt
      t.text :generation_response
      t.string :generation_status
      t.datetime :generated_at
      t.text :last_error
      t.integer :error_count, null: false, default: 0
      t.datetime :last_attempted_at
      t.string :root_tweet_id

      t.timestamps
    end

    add_index :x_threads, :status
    add_index :x_threads, [:status, :scheduled_at]
  end
end
