class CreateDigestSystem < ActiveRecord::Migration[8.1]
  def change
    create_table :digest_runs do |t|
      t.string :frequency, null: false
      t.string :status, null: false, default: "pending"
      t.string :audience, default: "active"
      t.text :special_instructions
      t.integer :total_count, default: 0
      t.integer :generated_count, default: 0
      t.integer :approved_count, default: 0
      t.integer :sent_count, default: 0
      t.integer :skipped_count, default: 0
      t.string :triggered_by
      t.jsonb :post_catalog, default: []
      t.datetime :generation_started_at
      t.datetime :generation_completed_at
      t.datetime :approved_at
      t.datetime :sent_at
      t.timestamps
    end

    create_table :digest_emails do |t|
      t.references :digest_run, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.string :status, null: false, default: "pending"
      t.string :generated_subject
      t.text :generated_body
      t.string :final_subject
      t.text :final_body
      t.text :diff
      t.jsonb :user_context, default: {}
      t.jsonb :post_data, default: {}
      t.string :membership_status
      # LLM debug fields
      t.text :llm_prompt
      t.text :llm_response
      t.string :llm_model
      t.integer :input_tokens
      t.integer :output_tokens
      t.integer :llm_duration_ms
      t.string :error_message
      t.datetime :generated_at
      t.datetime :approved_at
      t.datetime :sent_at
      t.timestamps

      t.index [:digest_run_id, :user_id], unique: true
    end

    create_table :digest_replies do |t|
      t.references :digest_email, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.text :raw_body, null: false
      t.text :extracted_body
      t.string :from_email
      t.string :subject
      t.string :message_id
      t.string :in_reply_to
      t.jsonb :extracted_memories, default: []
      t.string :processing_status, default: "pending"
      t.datetime :received_at
      t.timestamps

      t.index :message_id, unique: true
    end

    add_column :users, :last_digest_sent_at, :datetime
    add_column :users, :first_name_extracted, :string
  end
end
