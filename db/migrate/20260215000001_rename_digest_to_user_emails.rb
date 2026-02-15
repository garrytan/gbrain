class RenameDigestToUserEmails < ActiveRecord::Migration[8.1]
  def up
    # === STEP 1: Rename tables ===
    rename_table :digest_emails, :user_emails
    rename_table :digest_replies, :user_replies

    # === STEP 2: Rename FK column in user_replies ===
    rename_column :user_replies, :digest_email_id, :user_email_id

    # === STEP 3: Add new columns to user_emails ===
    add_column :user_emails, :email_type, :string, null: false, default: "digest"
    add_column :user_emails, :conversation_id, :bigint
    add_column :user_emails, :in_response_to_reply_id, :bigint
    add_column :user_emails, :sent_message_id, :string

    # Make digest_run_id nullable (welcome/response emails don't have a run)
    change_column_null :user_emails, :digest_run_id, true

    # === STEP 4: Add new columns to user_replies ===
    add_column :user_replies, :conversation_id, :bigint
    add_column :user_replies, :inbox_status, :string, default: "pending"

    # === STEP 5: Add admin_summary to applicant_screenings ===
    add_column :applicant_screenings, :admin_summary, :text

    # === STEP 6: Replace unique index with partial (WHERE digest_run_id IS NOT NULL) ===
    # Note: PostgreSQL auto-renames indexes when table is renamed
    # "index_digest_emails_on_digest_run_id_and_user_id" becomes
    # "index_user_emails_on_digest_run_id_and_user_id"
    remove_index :user_emails, name: "index_user_emails_on_digest_run_id_and_user_id"
    add_index :user_emails, [:digest_run_id, :user_id],
              unique: true,
              where: "digest_run_id IS NOT NULL",
              name: "index_user_emails_on_digest_run_id_and_user_id"

    # === STEP 7: Add new indexes ===
    # Inbox queue: filter by status, sort by recency
    add_index :user_replies, [:inbox_status, :created_at],
              order: { created_at: :desc },
              name: "index_user_replies_on_inbox_status_and_created_at"

    # User email lookup: find emails by user, status, recency
    add_index :user_emails, [:user_id, :status, :sent_at],
              order: { sent_at: :desc },
              name: "index_user_emails_on_user_status_sent"

    # Membership admin pagination
    add_index :memberships, [:status, :created_at],
              order: { created_at: :desc },
              name: "index_memberships_on_status_and_created_at"

    # Email type scoping
    add_index :user_emails, :email_type, name: "index_user_emails_on_email_type"

    # Conversation thread lookup
    add_index :user_emails, :conversation_id, name: "index_user_emails_on_conversation_id"
    add_index :user_replies, :conversation_id, name: "index_user_replies_on_conversation_id"

    # Response email lookup by reply
    add_index :user_emails, :in_response_to_reply_id,
              name: "index_user_emails_on_in_response_to_reply_id"

    # Sent message ID for Resend webhook matching
    add_index :user_emails, :sent_message_id,
              where: "sent_message_id IS NOT NULL",
              name: "index_user_emails_on_sent_message_id"

    # === STEP 8: Backfill ===
    # Every existing email is its own conversation root
    execute "UPDATE user_emails SET conversation_id = id"
    # Every existing reply inherits conversation_id from its email
    execute "UPDATE user_replies SET conversation_id = user_email_id"

    # === STEP 9: Add FKs ===
    add_foreign_key :user_emails, :user_emails, column: :conversation_id
    add_foreign_key :user_emails, :user_replies, column: :in_response_to_reply_id
    add_foreign_key :user_replies, :user_emails, column: :conversation_id
  end

  def down
    # Remove FKs
    remove_foreign_key :user_replies, column: :conversation_id
    remove_foreign_key :user_emails, column: :in_response_to_reply_id
    remove_foreign_key :user_emails, column: :conversation_id

    # Remove new indexes (while still on user_emails/user_replies tables)
    remove_index :user_emails, name: "index_user_emails_on_sent_message_id"
    remove_index :user_emails, name: "index_user_emails_on_in_response_to_reply_id"
    remove_index :user_replies, name: "index_user_replies_on_conversation_id"
    remove_index :user_emails, name: "index_user_emails_on_conversation_id"
    remove_index :user_emails, name: "index_user_emails_on_email_type"
    remove_index :memberships, name: "index_memberships_on_status_and_created_at"
    remove_index :user_emails, name: "index_user_emails_on_user_status_sent"
    remove_index :user_replies, name: "index_user_replies_on_inbox_status_and_created_at"

    # Restore original unique index (replace partial with non-partial)
    remove_index :user_emails, name: "index_user_emails_on_digest_run_id_and_user_id"

    # Remove new columns (while still on user_emails/user_replies names)
    remove_column :applicant_screenings, :admin_summary
    remove_column :user_replies, :inbox_status
    remove_column :user_replies, :conversation_id
    remove_column :user_emails, :sent_message_id
    remove_column :user_emails, :in_response_to_reply_id
    remove_column :user_emails, :conversation_id
    remove_column :user_emails, :email_type

    # Make digest_run_id non-nullable again
    change_column_null :user_emails, :digest_run_id, false

    # Rename FK column back
    rename_column :user_replies, :user_email_id, :digest_email_id

    # Rename tables back (PG auto-renames indexes to digest_* prefixes)
    rename_table :user_replies, :digest_replies
    rename_table :user_emails, :digest_emails

    # Add back the non-partial unique index (after rename, index names are digest_*)
    add_index :digest_emails, [:digest_run_id, :user_id],
              unique: true,
              name: "index_digest_emails_on_digest_run_id_and_user_id"
  end
end
