# Email attachments from inbound Resend emails.
#
# State machine:
#   pending → downloading → processing → complete
#      │          │             │
#      └──────────┴─────────────┴──→ error (error_count++, max 3)
class CreateEmailAttachments < ActiveRecord::Migration[8.0]
  def change
    create_table :email_attachments do |t|
      t.references :user_reply, null: false, foreign_key: true
      t.string :resend_attachment_id, null: false
      t.string :filename, null: false
      t.string :content_type, null: false
      t.integer :byte_size
      t.text :extracted_text
      t.text :visual_description
      t.string :processing_status, null: false, default: "pending"
      t.string :last_error
      t.integer :error_count, null: false, default: 0
      t.datetime :processed_at

      t.timestamps
    end

    add_index :email_attachments, :resend_attachment_id, unique: true
    add_index :email_attachments, :processing_status
  end
end
