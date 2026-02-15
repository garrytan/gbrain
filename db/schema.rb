# This file is auto-generated from the current state of the database. Instead
# of editing this file, please use the migrations feature of Active Record to
# incrementally modify your database, and then regenerate this schema definition.
#
# This file is the source Rails uses to define your schema when running `bin/rails
# db:schema:load`. When creating a new database, `bin/rails db:schema:load` tends to
# be faster and is potentially less error prone than running all of your
# migrations from scratch. Old migrations may fail to apply correctly if those
# migrations use external dependencies or application code.
#
# It's strongly recommended that you check this file into your version control system.

ActiveRecord::Schema[8.1].define(version: 2026_02_14_225321) do
  # These are extensions that must be enabled in order to support this database
  enable_extension "pg_catalog.plpgsql"
  enable_extension "postgis"
  enable_extension "vector"

  create_table "action_text_rich_texts", force: :cascade do |t|
    t.text "body"
    t.datetime "created_at", null: false
    t.string "name", null: false
    t.bigint "record_id", null: false
    t.string "record_type", null: false
    t.datetime "updated_at", null: false
    t.index ["record_type", "record_id", "name"], name: "index_action_text_rich_texts_uniqueness", unique: true
  end

  create_table "active_storage_attachments", force: :cascade do |t|
    t.bigint "blob_id", null: false
    t.datetime "created_at", null: false
    t.string "name", null: false
    t.bigint "record_id", null: false
    t.string "record_type", null: false
    t.index ["blob_id"], name: "index_active_storage_attachments_on_blob_id"
    t.index ["record_type", "record_id", "name", "blob_id"], name: "index_active_storage_attachments_uniqueness", unique: true
  end

  create_table "active_storage_blobs", force: :cascade do |t|
    t.bigint "byte_size", null: false
    t.string "checksum"
    t.string "content_type"
    t.datetime "created_at", null: false
    t.string "filename", null: false
    t.string "key", null: false
    t.text "metadata"
    t.string "service_name", null: false
    t.index ["key"], name: "index_active_storage_blobs_on_key", unique: true
  end

  create_table "active_storage_variant_records", force: :cascade do |t|
    t.bigint "blob_id", null: false
    t.string "variation_digest", null: false
    t.index ["blob_id", "variation_digest"], name: "index_active_storage_variant_records_uniqueness", unique: true
  end

  create_table "applicant_screenings", force: :cascade do |t|
    t.text "affinity_reasoning"
    t.integer "affinity_score"
    t.jsonb "block_list_matches", default: []
    t.datetime "created_at", null: false
    t.jsonb "flags", default: []
    t.text "last_error"
    t.jsonb "profile_snapshot", default: {}
    t.datetime "screened_at"
    t.string "screening_status", default: "pending"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["screening_status"], name: "index_applicant_screenings_on_screening_status"
    t.index ["user_id"], name: "index_applicant_screenings_on_user_id", unique: true
  end

  create_table "article_crawls", force: :cascade do |t|
    t.datetime "completed_at"
    t.bigint "content_source_id"
    t.bigint "crawl_run_id", null: false
    t.datetime "created_at", null: false
    t.text "error_message"
    t.datetime "started_at"
    t.integer "status", default: 0
    t.datetime "updated_at", null: false
    t.string "url", null: false
    t.index ["content_source_id"], name: "index_article_crawls_on_content_source_id"
    t.index ["crawl_run_id", "status"], name: "index_article_crawls_on_crawl_run_id_and_status"
    t.index ["crawl_run_id"], name: "index_article_crawls_on_crawl_run_id"
    t.index ["url"], name: "index_article_crawls_on_url"
  end

  create_table "article_views", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.integer "duration_seconds", default: 0
    t.bigint "post_id", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.datetime "visited_at", null: false
    t.index ["post_id", "visited_at"], name: "index_article_views_on_post_id_and_visited_at"
    t.index ["post_id"], name: "index_article_views_on_post_id"
    t.index ["user_id", "post_id", "visited_at"], name: "index_article_views_on_user_id_and_post_id_and_visited_at"
    t.index ["user_id", "visited_at"], name: "index_article_views_on_user_id_and_visited_at"
    t.index ["user_id"], name: "index_article_views_on_user_id"
  end

  create_table "ballot_measures", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.bigint "election_id", null: false
    t.text "fiscal_impact"
    t.text "full_text_url"
    t.integer "gl_position"
    t.text "gl_reasoning"
    t.string "identifier"
    t.bigint "jurisdiction_id"
    t.string "measure_type"
    t.decimal "no_pct", precision: 5, scale: 2
    t.integer "no_votes"
    t.text "official_summary"
    t.jsonb "opponents", default: []
    t.string "placed_by"
    t.text "plain_english_summary"
    t.string "result"
    t.jsonb "sources", default: []
    t.jsonb "supporters", default: []
    t.string "threshold"
    t.string "title"
    t.datetime "updated_at", null: false
    t.boolean "verified", default: false
    t.decimal "yes_pct", precision: 5, scale: 2
    t.integer "yes_votes"
    t.index ["election_id"], name: "index_ballot_measures_on_election_id"
    t.index ["jurisdiction_id"], name: "index_ballot_measures_on_jurisdiction_id"
  end

  create_table "blocked_accounts", force: :cascade do |t|
    t.text "bio"
    t.boolean "blocked_by_garrytan", default: true, null: false
    t.datetime "created_at", null: false
    t.string "display_name"
    t.datetime "hydrated_at"
    t.string "hydration_status", default: "pending", null: false
    t.jsonb "metadata", default: {}
    t.string "profile_image_url"
    t.jsonb "public_metrics", default: {}
    t.datetime "updated_at", null: false
    t.string "username"
    t.string "x_user_id", null: false
    t.index "lower((username)::text)", name: "index_blocked_accounts_on_lower_username"
    t.index "lower(TRIM(BOTH FROM display_name))", name: "index_blocked_accounts_on_lower_display_name"
    t.index ["display_name"], name: "index_blocked_accounts_on_display_name"
    t.index ["hydration_status"], name: "index_blocked_accounts_on_hydration_status"
    t.index ["username"], name: "index_blocked_accounts_on_username"
    t.index ["x_user_id"], name: "index_blocked_accounts_on_x_user_id", unique: true
  end

  create_table "candidacies", force: :cascade do |t|
    t.string "campaign_website"
    t.datetime "created_at", null: false
    t.jsonb "endorsements", default: []
    t.decimal "final_pct", precision: 5, scale: 2
    t.integer "final_votes"
    t.decimal "first_round_pct", precision: 5, scale: 2
    t.integer "first_round_votes"
    t.integer "funding_raised_cents"
    t.integer "funding_spent_cents"
    t.integer "gl_endorsement"
    t.text "gl_reasoning"
    t.boolean "is_incumbent", default: false
    t.boolean "is_write_in", default: false
    t.bigint "person_id", null: false
    t.jsonb "policy_positions", default: {}
    t.bigint "race_id", null: false
    t.datetime "updated_at", null: false
    t.boolean "withdrew", default: false
    t.date "withdrew_date"
    t.index ["person_id"], name: "index_candidacies_on_person_id"
    t.index ["race_id", "person_id"], name: "index_candidacies_on_race_id_and_person_id", unique: true
    t.index ["race_id"], name: "index_candidacies_on_race_id"
  end

  create_table "candidates", force: :cascade do |t|
    t.text "bio_summary"
    t.string "campaign_url"
    t.datetime "created_at", null: false
    t.text "endorsement_reasoning"
    t.integer "gl_endorsement"
    t.string "name"
    t.string "party"
    t.jsonb "positions"
    t.bigint "race_id", null: false
    t.datetime "updated_at", null: false
    t.index ["race_id"], name: "index_candidates_on_race_id"
  end

  create_table "channels", force: :cascade do |t|
    t.string "channel_type", null: false
    t.datetime "created_at", null: false
    t.text "description"
    t.string "display_name", null: false
    t.vector "embedding", limit: 1536
    t.boolean "is_active", default: true
    t.jsonb "keywords", default: []
    t.jsonb "metadata", default: {}
    t.string "name", null: false
    t.integer "position", default: 0
    t.text "summary"
    t.datetime "updated_at", null: false
    t.index ["channel_type"], name: "index_channels_on_channel_type"
    t.index ["embedding"], name: "index_channels_on_embedding", opclass: :vector_cosine_ops, using: :hnsw
    t.index ["is_active"], name: "index_channels_on_is_active"
    t.index ["name"], name: "index_channels_on_name", unique: true
  end

  create_table "chat_conversations", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.integer "message_count"
    t.string "title"
    t.datetime "updated_at", null: false
    t.datetime "user_deleted_at"
    t.bigint "user_id", null: false
    t.index ["user_id"], name: "index_chat_conversations_on_user_id"
  end

  create_table "chat_messages", force: :cascade do |t|
    t.bigint "chat_conversation_id", null: false
    t.jsonb "cited_source_ids", default: []
    t.text "content"
    t.datetime "created_at", null: false
    t.jsonb "metadata"
    t.string "role"
    t.datetime "updated_at", null: false
    t.index ["chat_conversation_id"], name: "index_chat_messages_on_chat_conversation_id"
  end

  create_table "comments", force: :cascade do |t|
    t.text "body", null: false
    t.datetime "created_at", null: false
    t.bigint "parent_id"
    t.bigint "post_id", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["parent_id"], name: "index_comments_on_parent_id"
    t.index ["post_id"], name: "index_comments_on_post_id"
    t.index ["user_id"], name: "index_comments_on_user_id"
  end

  create_table "content_bundle_items", force: :cascade do |t|
    t.bigint "content_bundle_id", null: false
    t.bigint "content_source_id", null: false
    t.datetime "created_at", null: false
    t.integer "position", null: false
    t.string "role"
    t.datetime "updated_at", null: false
    t.index ["content_bundle_id", "content_source_id"], name: "idx_bundle_items_unique_source", unique: true
    t.index ["content_bundle_id", "position"], name: "index_content_bundle_items_on_content_bundle_id_and_position"
    t.index ["content_bundle_id"], name: "index_content_bundle_items_on_content_bundle_id"
    t.index ["content_source_id"], name: "index_content_bundle_items_on_content_source_id"
  end

  create_table "content_bundles", force: :cascade do |t|
    t.string "bundle_type", null: false
    t.string "completeness_status", default: "pending", null: false
    t.datetime "context_generated_at"
    t.datetime "created_at", null: false
    t.string "display_headline"
    t.boolean "feed_eligible", default: true
    t.text "formatted_context"
    t.text "incomplete_reason"
    t.jsonb "metadata", default: {}
    t.boolean "post_worthy"
    t.text "post_worthy_reasoning"
    t.string "primary_author"
    t.datetime "published_at"
    t.bigint "root_content_source_id", null: false
    t.datetime "updated_at", null: false
    t.datetime "worthiness_evaluated_at"
    t.index ["completeness_status"], name: "index_content_bundles_on_completeness_status"
    t.index ["feed_eligible", "published_at"], name: "index_content_bundles_on_feed_eligible_and_published_at"
    t.index ["post_worthy"], name: "index_content_bundles_on_post_worthy"
    t.index ["root_content_source_id"], name: "index_content_bundles_on_root_content_source_id"
  end

  create_table "content_chunks", force: :cascade do |t|
    t.integer "chunk_position"
    t.text "chunk_text", null: false
    t.bigint "content_media_id"
    t.bigint "content_source_id", null: false
    t.datetime "created_at", null: false
    t.datetime "embedded_at"
    t.vector "embedding", limit: 1536
    t.integer "token_count"
    t.datetime "updated_at", null: false
    t.index ["content_media_id"], name: "index_content_chunks_on_content_media_id"
    t.index ["content_source_id"], name: "index_content_chunks_on_content_source_id"
    t.index ["embedding"], name: "index_content_chunks_on_embedding", opclass: :vector_cosine_ops, using: :hnsw
  end

  create_table "content_media", force: :cascade do |t|
    t.string "content_hash"
    t.bigint "content_source_id", null: false
    t.datetime "created_at", null: false
    t.datetime "deleted_at"
    t.bigint "duplicate_of_id"
    t.integer "error_count", default: 0, null: false
    t.jsonb "error_metadata", default: {}
    t.text "extracted_text"
    t.text "generated_summary"
    t.datetime "last_attempted_at"
    t.text "last_error"
    t.string "media_type", null: false
    t.jsonb "metadata", default: {}
    t.datetime "ocr_completed_at"
    t.string "original_url"
    t.integer "position", default: 0, null: false
    t.string "processing_status", default: "pending", null: false
    t.string "s3_key"
    t.string "source_id"
    t.bigint "thumbnail_id"
    t.datetime "updated_at", null: false
    t.text "visual_description"
    t.index ["content_hash"], name: "index_content_media_on_content_hash"
    t.index ["content_source_id", "original_url"], name: "idx_content_media_unique_source_url", unique: true, where: "((deleted_at IS NULL) AND (original_url IS NOT NULL))"
    t.index ["content_source_id", "position"], name: "index_content_media_on_content_source_id_and_position"
    t.index ["content_source_id"], name: "index_content_media_on_content_source_id"
    t.index ["deleted_at"], name: "idx_content_media_not_deleted", where: "(deleted_at IS NULL)"
    t.index ["media_type"], name: "index_content_media_on_media_type"
    t.index ["processing_status", "error_count"], name: "index_content_media_on_processing_status_and_error_count"
    t.index ["processing_status"], name: "index_content_media_on_processing_status"
    t.index ["source_id"], name: "index_content_media_on_source_id"
    t.index ["thumbnail_id"], name: "index_content_media_on_thumbnail_id"
  end

  create_table "content_sources", force: :cascade do |t|
    t.text "affinity_reasoning"
    t.integer "affinity_score"
    t.string "author"
    t.string "author_expertise"
    t.datetime "body_images_processed_at"
    t.datetime "classified_at"
    t.text "clean_content"
    t.string "content_hash"
    t.string "conversation_id"
    t.string "crawl_status", default: "pending", null: false
    t.datetime "created_at", null: false
    t.integer "error_count", default: 0, null: false
    t.jsonb "error_metadata", default: {}
    t.string "extraction_status", default: "pending"
    t.boolean "garrylist_worthy"
    t.text "generated_summary"
    t.string "in_reply_to_tweet_id"
    t.datetime "last_attempted_at"
    t.datetime "last_embedded_at"
    t.text "last_error"
    t.datetime "last_fetched_at"
    t.jsonb "metadata", default: {}
    t.bigint "organization_id"
    t.bigint "parent_content_source_id"
    t.string "pdf_extraction_method"
    t.bigint "pdf_hosted_file_id"
    t.integer "pdf_page_count"
    t.bigint "publication_id"
    t.string "publication_type"
    t.datetime "published_at"
    t.text "raw_content"
    t.string "relationship_type"
    t.datetime "scored_at"
    t.string "source_type", null: false
    t.string "source_url", null: false
    t.integer "thread_position"
    t.string "title"
    t.datetime "updated_at", null: false
    t.integer "word_count"
    t.index ["affinity_score"], name: "index_content_sources_on_affinity_score"
    t.index ["classified_at"], name: "index_content_sources_on_classified_at"
    t.index ["conversation_id"], name: "index_content_sources_on_conversation_id"
    t.index ["crawl_status", "error_count"], name: "index_content_sources_on_crawl_status_and_error_count"
    t.index ["crawl_status"], name: "index_content_sources_on_crawl_status"
    t.index ["garrylist_worthy"], name: "index_content_sources_on_garrylist_worthy", where: "(garrylist_worthy = true)"
    t.index ["organization_id"], name: "index_content_sources_on_organization_id"
    t.index ["parent_content_source_id"], name: "index_content_sources_on_parent_content_source_id"
    t.index ["pdf_hosted_file_id"], name: "index_content_sources_on_pdf_hosted_file_id"
    t.index ["publication_id", "created_at"], name: "index_content_sources_on_publication_id_and_created_at"
    t.index ["publication_id"], name: "index_content_sources_on_publication_id"
    t.index ["source_type"], name: "index_content_sources_on_source_type"
    t.index ["source_url"], name: "index_content_sources_on_source_url", unique: true
  end

  create_table "crawl_runs", force: :cascade do |t|
    t.datetime "completed_at"
    t.datetime "created_at", null: false
    t.text "error_message"
    t.integer "failed_articles", default: 0
    t.jsonb "metadata", default: {}
    t.integer "processed_articles", default: 0
    t.bigint "publication_id", null: false
    t.integer "skipped_articles", default: 0
    t.datetime "started_at"
    t.integer "status", default: 0
    t.integer "successful_articles", default: 0
    t.integer "total_articles", default: 0
    t.datetime "updated_at", null: false
    t.index ["created_at"], name: "index_crawl_runs_on_created_at"
    t.index ["publication_id", "status"], name: "index_crawl_runs_on_publication_id_and_status"
    t.index ["publication_id"], name: "index_crawl_runs_on_publication_id"
  end

  create_table "cron_logs", force: :cascade do |t|
    t.datetime "completed_at"
    t.datetime "created_at", null: false
    t.integer "duration_ms"
    t.text "error_message"
    t.datetime "started_at", null: false
    t.string "status", default: "running", null: false
    t.string "task_key", null: false
    t.datetime "updated_at", null: false
    t.index ["task_key", "started_at"], name: "index_cron_logs_on_task_key_and_started_at"
    t.index ["task_key"], name: "index_cron_logs_on_task_key"
  end

  create_table "digest_emails", force: :cascade do |t|
    t.datetime "approved_at"
    t.datetime "created_at", null: false
    t.text "diff"
    t.bigint "digest_run_id", null: false
    t.string "error_message"
    t.text "final_body"
    t.string "final_subject"
    t.datetime "generated_at"
    t.text "generated_body"
    t.string "generated_subject"
    t.integer "input_tokens"
    t.integer "llm_duration_ms"
    t.string "llm_model"
    t.text "llm_prompt"
    t.text "llm_response"
    t.string "membership_status"
    t.integer "output_tokens"
    t.jsonb "personal_references", default: {}
    t.jsonb "post_data", default: {}
    t.datetime "sent_at"
    t.string "status", default: "pending", null: false
    t.datetime "updated_at", null: false
    t.jsonb "user_context", default: {}
    t.bigint "user_id", null: false
    t.index ["digest_run_id", "user_id"], name: "index_digest_emails_on_digest_run_id_and_user_id", unique: true
    t.index ["digest_run_id"], name: "index_digest_emails_on_digest_run_id"
    t.index ["user_id"], name: "index_digest_emails_on_user_id"
  end

  create_table "digest_replies", force: :cascade do |t|
    t.datetime "admin_read_at"
    t.datetime "created_at", null: false
    t.bigint "digest_email_id", null: false
    t.text "extracted_body"
    t.jsonb "extracted_memories", default: []
    t.string "from_email"
    t.string "in_reply_to"
    t.string "message_id"
    t.string "processing_status", default: "pending"
    t.text "raw_body", null: false
    t.datetime "received_at"
    t.string "subject"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["digest_email_id"], name: "index_digest_replies_on_digest_email_id"
    t.index ["message_id"], name: "index_digest_replies_on_message_id", unique: true
    t.index ["user_id"], name: "index_digest_replies_on_user_id"
  end

  create_table "digest_runs", force: :cascade do |t|
    t.datetime "approved_at"
    t.integer "approved_count", default: 0
    t.string "audience", default: "active"
    t.datetime "created_at", null: false
    t.string "frequency", null: false
    t.integer "generated_count", default: 0
    t.datetime "generation_completed_at"
    t.datetime "generation_started_at"
    t.datetime "period_end"
    t.datetime "period_start"
    t.jsonb "post_catalog", default: []
    t.datetime "sent_at"
    t.integer "sent_count", default: 0
    t.integer "skipped_count", default: 0
    t.text "special_instructions"
    t.string "status", default: "pending", null: false
    t.integer "total_count", default: 0
    t.string "triggered_by"
    t.datetime "updated_at", null: false
  end

  create_table "districts", force: :cascade do |t|
    t.geography "boundary", limit: {srid: 4326, type: "geometry", geographic: true}
    t.string "code", null: false
    t.datetime "created_at", null: false
    t.string "district_type", null: false
    t.bigint "jurisdiction_id", null: false
    t.jsonb "metadata", default: {}
    t.string "name"
    t.integer "number"
    t.datetime "updated_at", null: false
    t.index ["boundary"], name: "index_districts_on_boundary", using: :gist
    t.index ["jurisdiction_id", "district_type", "code"], name: "index_districts_on_jurisdiction_id_and_district_type_and_code", unique: true
    t.index ["jurisdiction_id"], name: "index_districts_on_jurisdiction_id"
  end

  create_table "donation_receipts", force: :cascade do |t|
    t.integer "amount_cents", null: false
    t.datetime "created_at", null: false
    t.date "donation_date", null: false
    t.string "organization_name", null: false
    t.string "status", default: "pending", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["status"], name: "index_donation_receipts_on_status"
    t.index ["user_id"], name: "index_donation_receipts_on_user_id"
  end

  create_table "elections", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.date "date"
    t.date "early_voting_end"
    t.date "early_voting_start"
    t.string "election_type"
    t.string "jurisdiction"
    t.bigint "jurisdiction_id"
    t.jsonb "metadata", default: {}
    t.string "name"
    t.date "registration_deadline"
    t.datetime "updated_at", null: false
    t.index ["jurisdiction_id", "date", "election_type"], name: "index_elections_on_jurisdiction_id_and_date_and_election_type", unique: true, where: "(jurisdiction_id IS NOT NULL)"
    t.index ["jurisdiction_id"], name: "index_elections_on_jurisdiction_id"
  end

  create_table "email_events", force: :cascade do |t|
    t.string "clicked_url"
    t.datetime "created_at", null: false
    t.string "email_address", null: false
    t.string "event_type", null: false
    t.string "mailer_class"
    t.jsonb "payload", default: {}
    t.string "resend_email_id"
    t.string "subject"
    t.datetime "updated_at", null: false
    t.bigint "user_id"
    t.string "webhook_id"
    t.index ["email_address", "event_type"], name: "index_email_events_on_email_address_and_event_type"
    t.index ["email_address"], name: "index_email_events_on_email_address"
    t.index ["resend_email_id", "event_type"], name: "index_email_events_on_resend_email_id_and_event_type"
    t.index ["resend_email_id"], name: "index_email_events_on_resend_email_id"
    t.index ["user_id"], name: "index_email_events_on_user_id"
    t.index ["webhook_id"], name: "idx_email_events_unique_webhook_id", unique: true, where: "(webhook_id IS NOT NULL)"
  end

  create_table "email_subscribers", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.string "email"
    t.string "source_url"
    t.datetime "updated_at", null: false
    t.jsonb "utm_params", default: {}
    t.index ["email"], name: "index_email_subscribers_on_email", unique: true
  end

  create_table "feature_flags", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.string "description"
    t.boolean "enabled", default: false, null: false
    t.string "key", null: false
    t.datetime "updated_at", null: false
    t.index ["key"], name: "index_feature_flags_on_key", unique: true
  end

  create_table "highlight_sets", force: :cascade do |t|
    t.integer "active_option_index"
    t.jsonb "active_regions", default: []
    t.bigint "content_media_id", null: false
    t.datetime "created_at", null: false
    t.text "instructions"
    t.string "intent"
    t.jsonb "ocr_data", default: {}
    t.jsonb "options", default: []
    t.text "post_context"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["content_media_id"], name: "index_highlight_sets_on_content_media_id", unique: true
    t.index ["user_id"], name: "index_highlight_sets_on_user_id"
  end

  create_table "incumbents", force: :cascade do |t|
    t.boolean "appointed", default: false
    t.datetime "created_at", null: false
    t.text "departure_reason"
    t.bigint "district_id"
    t.bigint "office_id", null: false
    t.bigint "person_id", null: false
    t.string "status"
    t.date "term_end"
    t.date "term_start"
    t.datetime "updated_at", null: false
    t.index ["district_id"], name: "index_incumbents_on_district_id"
    t.index ["office_id", "district_id", "person_id", "term_start"], name: "index_incumbents_uniqueness", unique: true
    t.index ["office_id"], name: "index_incumbents_on_office_id"
    t.index ["person_id"], name: "index_incumbents_on_person_id"
  end

  create_table "ingest_logs", force: :cascade do |t|
    t.bigint "content_bundle_id"
    t.bigint "content_media_id"
    t.bigint "content_source_id"
    t.datetime "created_at", null: false
    t.float "duration_ms"
    t.string "job_id"
    t.string "level", default: "info"
    t.text "message"
    t.jsonb "metadata", default: {}
    t.string "step"
    t.string "thread_id"
    t.bigint "x_post_id"
    t.index ["content_bundle_id"], name: "index_ingest_logs_on_content_bundle_id"
    t.index ["content_media_id"], name: "index_ingest_logs_on_content_media_id"
    t.index ["content_source_id"], name: "index_ingest_logs_on_content_source_id"
    t.index ["job_id", "created_at"], name: "index_ingest_logs_on_job_id_and_created_at"
    t.index ["job_id"], name: "index_ingest_logs_on_job_id"
    t.index ["level"], name: "index_ingest_logs_on_level"
    t.index ["step"], name: "index_ingest_logs_on_step"
    t.index ["x_post_id", "created_at"], name: "index_ingest_logs_on_x_post_id_and_created_at"
    t.index ["x_post_id"], name: "index_ingest_logs_on_x_post_id"
  end

  create_table "jurisdictions", force: :cascade do |t|
    t.string "code", null: false
    t.datetime "created_at", null: false
    t.boolean "is_consolidated_city_county", default: false
    t.string "jurisdiction_type"
    t.jsonb "metadata", default: {}
    t.string "name", null: false
    t.bigint "parent_id"
    t.datetime "updated_at", null: false
    t.jsonb "voting_methods", default: {}
    t.index ["code"], name: "index_jurisdictions_on_code", unique: true
    t.index ["parent_id"], name: "index_jurisdictions_on_parent_id"
  end

  create_table "memberships", force: :cascade do |t|
    t.datetime "activated_at"
    t.string "activation_source"
    t.datetime "applied_at"
    t.datetime "approved_at"
    t.text "civic_anger_story"
    t.text "civic_engagement"
    t.jsonb "civic_engagement_selected", default: []
    t.text "civic_issues"
    t.jsonb "civic_issues_selected", default: []
    t.datetime "created_at", null: false
    t.integer "current_step", default: 0
    t.jsonb "evaluation_data", default: {}
    t.datetime "expires_at"
    t.text "grew_up"
    t.text "influential_leader"
    t.string "location"
    t.string "membership_type", default: "standard", null: false
    t.text "most_broken"
    t.string "referral_source"
    t.datetime "rejected_at"
    t.string "status", default: "applied", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.text "why_join"
    t.index ["status"], name: "index_memberships_on_status"
    t.index ["user_id"], name: "index_memberships_on_user_id", unique: true
  end

  create_table "offices", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.integer "district_count"
    t.boolean "is_districted", default: false
    t.bigint "jurisdiction_id", null: false
    t.string "level"
    t.jsonb "metadata", default: {}
    t.boolean "nonpartisan", default: false
    t.integer "term_limit"
    t.integer "term_years"
    t.string "title", null: false
    t.datetime "updated_at", null: false
    t.string "voting_method"
    t.index ["jurisdiction_id", "title"], name: "index_offices_on_jurisdiction_id_and_title", unique: true
    t.index ["jurisdiction_id"], name: "index_offices_on_jurisdiction_id"
  end

  create_table "organizations", force: :cascade do |t|
    t.boolean "active", default: true
    t.jsonb "core_issues", default: []
    t.datetime "created_at", null: false
    t.text "description"
    t.integer "gl_affinity_score", default: 0
    t.string "group_type"
    t.string "membership_url"
    t.text "mission_statement"
    t.string "name", null: false
    t.jsonb "policy_positions", default: {}
    t.vector "profile_embedding", limit: 1536
    t.string "region"
    t.string "slug", null: false
    t.datetime "updated_at", null: false
    t.jsonb "url_patterns", default: []
    t.string "website_url"
    t.index ["active"], name: "index_organizations_on_active"
    t.index ["gl_affinity_score"], name: "index_organizations_on_gl_affinity_score"
    t.index ["profile_embedding"], name: "index_organizations_on_profile_embedding", opclass: :vector_cosine_ops, using: :hnsw
    t.index ["region"], name: "index_organizations_on_region"
    t.index ["slug"], name: "index_organizations_on_slug", unique: true
  end

  create_table "pdf_hosted_files", force: :cascade do |t|
    t.string "content_hash", null: false
    t.datetime "created_at", null: false
    t.integer "file_size"
    t.integer "page_count"
    t.string "s3_key", null: false
    t.string "source_url", null: false
    t.datetime "updated_at", null: false
    t.index ["content_hash"], name: "index_pdf_hosted_files_on_content_hash", unique: true
    t.index ["s3_key"], name: "index_pdf_hosted_files_on_s3_key", unique: true
    t.index ["source_url"], name: "index_pdf_hosted_files_on_source_url"
  end

  create_table "people", force: :cascade do |t|
    t.text "bio"
    t.datetime "created_at", null: false
    t.string "name", null: false
    t.string "party"
    t.string "photo_url"
    t.jsonb "previous_offices", default: []
    t.string "slug", null: false
    t.jsonb "social_links", default: {}
    t.datetime "updated_at", null: false
    t.string "website"
    t.index ["slug"], name: "index_people_on_slug", unique: true
  end

  create_table "permaslugs", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.bigint "post_id", null: false
    t.boolean "primary", default: false, null: false
    t.string "slug", null: false
    t.datetime "updated_at", null: false
    t.index ["post_id"], name: "index_permaslugs_on_post_id"
    t.index ["slug"], name: "index_permaslugs_on_slug", unique: true
  end

  create_table "post_bundle_associations", force: :cascade do |t|
    t.bigint "content_bundle_id", null: false
    t.datetime "created_at", null: false
    t.bigint "post_id", null: false
    t.datetime "updated_at", null: false
    t.index ["content_bundle_id"], name: "index_post_bundle_associations_on_content_bundle_id"
    t.index ["post_id", "content_bundle_id"], name: "idx_post_bundle_assoc_unique", unique: true
    t.index ["post_id"], name: "index_post_bundle_associations_on_post_id"
  end

  create_table "post_classifications", force: :cascade do |t|
    t.bigint "channel_id", null: false
    t.float "confidence", default: 1.0, null: false
    t.datetime "created_at", null: false
    t.boolean "inherited", default: true
    t.bigint "post_id", null: false
    t.datetime "updated_at", null: false
    t.index ["channel_id"], name: "index_post_classifications_on_channel_id"
    t.index ["post_id", "channel_id"], name: "idx_post_class_unique", unique: true
    t.index ["post_id"], name: "index_post_classifications_on_post_id"
  end

  create_table "posts", force: :cascade do |t|
    t.datetime "approved_at"
    t.bigint "approved_by_id"
    t.datetime "async_job_started_at"
    t.string "async_job_type"
    t.bigint "author_id", null: false
    t.string "category"
    t.bigint "content_bundle_id"
    t.datetime "created_at", null: false
    t.datetime "display_date"
    t.bigint "featured_content_media_id"
    t.string "featured_image_source_url"
    t.datetime "generated_at"
    t.text "generation_prompt"
    t.text "generation_response"
    t.string "generation_status", default: "manual", null: false
    t.text "image_caption"
    t.float "median_time_on_page"
    t.float "median_time_on_page_7d"
    t.jsonb "outline"
    t.jsonb "pending_content_urls", default: []
    t.boolean "pinned", default: false, null: false
    t.datetime "pinned_at"
    t.integer "pinned_position"
    t.datetime "published_at"
    t.jsonb "research_context"
    t.tsvector "search_vector"
    t.string "status", default: "draft", null: false
    t.jsonb "structured_content", default: {}, null: false
    t.text "subtitle"
    t.string "title", null: false
    t.datetime "updated_at", null: false
    t.text "user_prompt"
    t.integer "view_count", default: 0, null: false
    t.integer "view_count_7d", default: 0, null: false
    t.datetime "view_count_synced_at"
    t.string "visibility", default: "public", null: false
    t.index ["approved_by_id"], name: "index_posts_on_approved_by_id"
    t.index ["author_id"], name: "index_posts_on_author_id"
    t.index ["content_bundle_id"], name: "idx_posts_unique_bundle", unique: true, where: "(content_bundle_id IS NOT NULL)"
    t.index ["content_bundle_id"], name: "index_posts_on_content_bundle_id"
    t.index ["featured_content_media_id"], name: "index_posts_on_featured_content_media_id"
    t.index ["generation_status"], name: "index_posts_on_generation_status"
    t.index ["pinned"], name: "index_posts_on_pinned_unique", unique: true, where: "(pinned = true)"
    t.index ["pinned_position"], name: "index_posts_on_pinned_position", unique: true, where: "(pinned_position IS NOT NULL)"
    t.index ["search_vector"], name: "index_posts_on_search_vector", using: :gin
    t.index ["status", "display_date"], name: "index_posts_on_status_and_display_date"
    t.index ["status", "published_at"], name: "index_posts_on_status_and_published_at"
    t.index ["status"], name: "index_posts_on_status"
    t.index ["view_count"], name: "index_posts_on_view_count"
    t.index ["view_count_7d"], name: "index_posts_on_view_count_7d"
    t.index ["visibility"], name: "index_posts_on_visibility"
  end

  create_table "processing_outcomes", force: :cascade do |t|
    t.integer "attempt_number", default: 1
    t.integer "batch_number"
    t.datetime "completed_at"
    t.bigint "content_media_id"
    t.bigint "content_source_id"
    t.datetime "created_at", null: false
    t.float "duration_ms"
    t.text "error_backtrace"
    t.string "error_class"
    t.jsonb "error_context", default: {}
    t.text "error_message"
    t.string "operation_type", null: false
    t.string "outcome", null: false
    t.integer "pass_number"
    t.bigint "processing_run_id", null: false
    t.string "service_name"
    t.datetime "started_at"
    t.string "status", default: "running"
    t.string "target_url"
    t.string "thread_id"
    t.datetime "updated_at", null: false
    t.boolean "will_retry", default: false
    t.index ["content_media_id"], name: "index_processing_outcomes_on_content_media_id"
    t.index ["content_source_id"], name: "index_processing_outcomes_on_content_source_id"
    t.index ["operation_type", "outcome"], name: "index_processing_outcomes_on_operation_type_and_outcome"
    t.index ["operation_type"], name: "index_processing_outcomes_on_operation_type"
    t.index ["outcome"], name: "index_processing_outcomes_on_outcome"
    t.index ["processing_run_id", "started_at"], name: "index_processing_outcomes_on_processing_run_id_and_started_at"
    t.index ["processing_run_id", "status"], name: "index_processing_outcomes_on_processing_run_id_and_status"
    t.index ["processing_run_id"], name: "index_processing_outcomes_on_processing_run_id"
  end

  create_table "processing_runs", force: :cascade do |t|
    t.datetime "completed_at"
    t.bigint "content_bundle_id"
    t.datetime "created_at", null: false
    t.jsonb "current_step_detail", default: {}
    t.jsonb "degraded_details", default: {}
    t.string "degraded_reason"
    t.float "duration_ms"
    t.text "error_backtrace"
    t.string "error_class"
    t.text "error_message"
    t.float "estimated_duration_ms"
    t.string "final_step"
    t.text "generation_prompt"
    t.text "generation_response"
    t.string "job_id", null: false
    t.string "job_type", default: "ProcessJob"
    t.datetime "phase_1_completed_at"
    t.datetime "phase_1_started_at"
    t.datetime "phase_2_completed_at"
    t.datetime "phase_2_started_at"
    t.bigint "post_id"
    t.text "research_prompt"
    t.text "research_response"
    t.datetime "started_at"
    t.string "status", default: "running"
    t.datetime "updated_at", null: false
    t.bigint "user_id"
    t.integer "work_items_failed", default: 0
    t.integer "work_items_success", default: 0
    t.integer "work_items_total", default: 0
    t.bigint "x_post_id"
    t.index ["content_bundle_id"], name: "index_processing_runs_on_content_bundle_id"
    t.index ["job_id"], name: "index_processing_runs_on_job_id", unique: true
    t.index ["post_id", "created_at"], name: "index_processing_runs_on_post_id_created_at_desc", order: { created_at: :desc }
    t.index ["post_id"], name: "index_processing_runs_on_post_id"
    t.index ["started_at"], name: "index_processing_runs_on_started_at"
    t.index ["status", "started_at"], name: "index_processing_runs_on_status_and_started_at"
    t.index ["status"], name: "index_processing_runs_on_status"
    t.index ["user_id"], name: "index_processing_runs_on_user_id"
    t.index ["x_post_id"], name: "index_processing_runs_on_x_post_id"
  end

  create_table "publications", force: :cascade do |t|
    t.boolean "active", default: true
    t.integer "article_count", default: 0
    t.string "article_link_selector"
    t.string "author_selector"
    t.string "content_selector"
    t.integer "crawl_delay_ms", default: 500
    t.jsonb "crawl_notes", default: {}
    t.datetime "created_at", null: false
    t.string "date_format"
    t.string "date_selector"
    t.datetime "last_analyzed_at"
    t.datetime "last_crawled_at"
    t.text "last_error"
    t.integer "max_articles_per_sync", default: 50
    t.string "name", null: false
    t.bigint "organization_id"
    t.string "pagination_pattern"
    t.boolean "requires_js", default: false
    t.string "root_url", null: false
    t.string "rss_url"
    t.string "scraper_type", default: "firecrawl"
    t.string "slug", null: false
    t.string "source_type", null: false
    t.integer "status", default: 0
    t.string "title_selector"
    t.datetime "updated_at", null: false
    t.index ["active"], name: "index_publications_on_active"
    t.index ["organization_id"], name: "index_publications_on_organization_id"
    t.index ["slug"], name: "index_publications_on_slug", unique: true
  end

  create_table "races", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.bigint "district_id"
    t.integer "district_number"
    t.string "district_type"
    t.bigint "election_id", null: false
    t.bigint "gl_endorsed_candidate_id"
    t.boolean "is_recall", default: false
    t.boolean "is_runoff", default: false
    t.boolean "is_special", default: false
    t.string "jurisdiction"
    t.string "name"
    t.bigint "office_id"
    t.bigint "primary_race_id"
    t.jsonb "results", default: {}
    t.jsonb "sources", default: []
    t.string "status"
    t.integer "total_votes"
    t.datetime "updated_at", null: false
    t.boolean "verified", default: false
    t.index ["district_id"], name: "index_races_on_district_id"
    t.index ["election_id", "office_id", "district_id"], name: "index_races_on_election_id_and_office_id_and_district_id", unique: true, where: "(office_id IS NOT NULL)"
    t.index ["election_id"], name: "index_races_on_election_id"
    t.index ["gl_endorsed_candidate_id"], name: "index_races_on_gl_endorsed_candidate_id"
    t.index ["office_id"], name: "index_races_on_office_id"
    t.index ["primary_race_id"], name: "index_races_on_primary_race_id"
  end

  create_table "sessions", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.string "ip_address"
    t.datetime "updated_at", null: false
    t.string "user_agent"
    t.bigint "user_id", null: false
    t.index ["user_id"], name: "index_sessions_on_user_id"
  end

  create_table "social_connections", force: :cascade do |t|
    t.text "access_token"
    t.datetime "created_at", null: false
    t.datetime "disconnected_at"
    t.string "display_name"
    t.string "profile_image_url"
    t.string "profile_url"
    t.string "provider", null: false
    t.jsonb "raw_data", default: {}
    t.text "refresh_token"
    t.datetime "token_expires_at"
    t.string "uid", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.string "username"
    t.datetime "verified_at", null: false
    t.index ["provider", "uid"], name: "idx_social_connections_active_provider_uid", unique: true, where: "(disconnected_at IS NULL)"
    t.index ["user_id", "provider"], name: "idx_social_connections_active_user_provider", unique: true, where: "(disconnected_at IS NULL)"
    t.index ["user_id"], name: "index_social_connections_on_user_id"
  end

  create_table "stripe_payments", force: :cascade do |t|
    t.integer "amount_cents", null: false
    t.datetime "created_at", null: false
    t.string "status", default: "pending", null: false
    t.string "stripe_payment_intent_id"
    t.string "stripe_session_id", null: false
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["stripe_session_id"], name: "index_stripe_payments_on_stripe_session_id", unique: true
    t.index ["user_id"], name: "index_stripe_payments_on_user_id"
  end

  create_table "team_members", force: :cascade do |t|
    t.text "bio"
    t.datetime "created_at", null: false
    t.integer "display_order", default: 0, null: false
    t.string "name", null: false
    t.string "title", null: false
    t.datetime "updated_at", null: false
    t.index ["display_order"], name: "index_team_members_on_display_order"
  end

  create_table "tweet_links", force: :cascade do |t|
    t.text "commentary"
    t.datetime "created_at", null: false
    t.bigint "linked_content_id", null: false
    t.integer "sentiment", default: 0
    t.float "sentiment_confidence"
    t.bigint "tweet_id", null: false
    t.datetime "updated_at", null: false
    t.bigint "x_account_id", null: false
    t.index ["linked_content_id", "x_account_id"], name: "index_tweet_links_on_linked_content_id_and_x_account_id", unique: true
    t.index ["linked_content_id"], name: "index_tweet_links_on_linked_content_id"
    t.index ["tweet_id"], name: "index_tweet_links_on_tweet_id"
    t.index ["x_account_id"], name: "index_tweet_links_on_x_account_id"
  end

  create_table "user_channel_preferences", force: :cascade do |t|
    t.bigint "channel_id", null: false
    t.integer "confidence", default: 50
    t.datetime "created_at", null: false
    t.text "reasoning"
    t.string "source"
    t.string "stance"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["channel_id"], name: "index_user_channel_preferences_on_channel_id"
    t.index ["user_id", "channel_id"], name: "index_user_channel_preferences_on_user_id_and_channel_id", unique: true
    t.index ["user_id"], name: "index_user_channel_preferences_on_user_id"
  end

  create_table "user_memories", force: :cascade do |t|
    t.string "category"
    t.bigint "channel_id"
    t.integer "confidence", default: 50
    t.text "content", null: false
    t.datetime "created_at", null: false
    t.vector "embedding", limit: 1536
    t.datetime "last_reinforced_at"
    t.string "memory_type", null: false
    t.integer "reinforcement_count", default: 1
    t.text "source_context"
    t.boolean "superseded", default: false
    t.bigint "superseded_by_id"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["channel_id"], name: "index_user_memories_on_channel_id"
    t.index ["embedding"], name: "index_user_memories_on_embedding", opclass: :vector_cosine_ops, using: :hnsw
    t.index ["user_id", "category"], name: "index_user_memories_on_user_id_and_category"
    t.index ["user_id", "channel_id"], name: "index_user_memories_on_user_id_and_channel_id"
    t.index ["user_id", "memory_type"], name: "index_user_memories_on_user_id_and_memory_type"
    t.index ["user_id", "superseded"], name: "index_user_memories_on_user_id_and_superseded"
    t.index ["user_id"], name: "index_user_memories_on_user_id"
  end

  create_table "user_organization_matches", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.text "match_reasoning"
    t.decimal "match_score", precision: 5, scale: 4
    t.jsonb "matching_issues", default: []
    t.bigint "organization_id", null: false
    t.string "status", default: "suggested"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["organization_id"], name: "index_user_organization_matches_on_organization_id"
    t.index ["user_id", "match_score"], name: "index_user_organization_matches_on_user_id_and_match_score"
    t.index ["user_id", "organization_id"], name: "index_user_organization_matches_on_user_id_and_organization_id", unique: true
    t.index ["user_id", "status"], name: "index_user_organization_matches_on_user_id_and_status"
    t.index ["user_id"], name: "index_user_organization_matches_on_user_id"
  end

  create_table "user_political_profiles", force: :cascade do |t|
    t.jsonb "admired_politicians", default: []
    t.integer "completeness_score", default: 0
    t.datetime "created_at", null: false
    t.jsonb "disliked_politicians", default: []
    t.text "garrys_list_motivation"
    t.jsonb "issue_positions", default: []
    t.text "political_goals"
    t.text "political_origin_story"
    t.text "profile_summary"
    t.jsonb "questions_asked", default: []
    t.datetime "summary_updated_at"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["user_id"], name: "index_user_political_profiles_on_user_id", unique: true
  end

  create_table "users", force: :cascade do |t|
    t.datetime "accepted_tos_at"
    t.string "address_1"
    t.string "address_2"
    t.boolean "admin", default: false, null: false
    t.string "city"
    t.string "country", default: "US"
    t.string "county"
    t.datetime "created_at", null: false
    t.jsonb "districts", default: {}
    t.string "email_address", null: false
    t.string "email_frequency", default: "weekly"
    t.datetime "email_verified_at"
    t.string "first_name_extracted"
    t.string "instagram_handle"
    t.datetime "last_digest_sent_at"
    t.decimal "latitude", precision: 10, scale: 7
    t.jsonb "location_history", default: []
    t.decimal "longitude", precision: 10, scale: 7
    t.string "name"
    t.string "password_digest"
    t.string "primary_district_code"
    t.string "primary_district_type"
    t.string "provider"
    t.boolean "public_profile", default: true
    t.jsonb "signup_metadata", default: {}
    t.string "state"
    t.integer "supervisor_district"
    t.string "threads_handle"
    t.string "uid"
    t.datetime "updated_at", null: false
    t.string "x_handle"
    t.string "zip_code"
    t.index ["email_address"], name: "index_users_on_email_address", unique: true
    t.index ["primary_district_type", "primary_district_code"], name: "index_users_on_primary_district_type_and_primary_district_code"
    t.index ["provider", "uid"], name: "index_users_on_provider_and_uid", unique: true, where: "((provider IS NOT NULL) AND (uid IS NOT NULL))"
  end

  create_table "x_accounts", force: :cascade do |t|
    t.boolean "active", default: true
    t.datetime "created_at", null: false
    t.string "display_name"
    t.boolean "is_garry", default: false
    t.datetime "last_synced_at"
    t.string "last_tweet_id"
    t.jsonb "metadata", default: {}
    t.bigint "organization_id"
    t.datetime "updated_at", null: false
    t.string "user_id"
    t.string "username", null: false
    t.index ["active"], name: "index_x_accounts_on_active"
    t.index ["is_garry"], name: "index_x_accounts_on_is_garry"
    t.index ["organization_id"], name: "index_x_accounts_on_organization_id"
    t.index ["username"], name: "index_x_accounts_on_username", unique: true
  end

  create_table "x_posts", force: :cascade do |t|
    t.string "author_id"
    t.string "author_username", null: false
    t.datetime "bundle_created_at"
    t.boolean "can_retry", default: false
    t.bigint "channel_id"
    t.string "classification_category"
    t.string "classification_confidence"
    t.text "classification_reasoning"
    t.datetime "classified_at"
    t.bigint "content_bundle_id"
    t.bigint "content_source_id"
    t.string "conversation_id"
    t.datetime "created_at", null: false
    t.jsonb "degraded_details", default: {}
    t.string "degraded_reason"
    t.boolean "garrylist_worthy"
    t.bigint "in_reply_to_id"
    t.datetime "post_generated_at"
    t.bigint "post_id"
    t.datetime "processing_attempted_at"
    t.text "processing_error"
    t.string "processing_step", default: "pending"
    t.bigint "quoted_id"
    t.jsonb "raw_api_response", default: {}, null: false
    t.bigint "reposted_id"
    t.text "text", null: false
    t.string "tweet_id", null: false
    t.datetime "tweeted_at", null: false
    t.datetime "updated_at", null: false
    t.bigint "x_account_id"
    t.index ["author_username", "tweeted_at"], name: "index_x_posts_on_author_username_and_tweeted_at"
    t.index ["channel_id"], name: "index_x_posts_on_channel_id"
    t.index ["content_bundle_id"], name: "index_x_posts_on_content_bundle_id"
    t.index ["content_source_id"], name: "index_x_posts_on_content_source_id"
    t.index ["conversation_id"], name: "index_x_posts_on_conversation_id"
    t.index ["degraded_reason"], name: "index_x_posts_on_degraded_reason"
    t.index ["garrylist_worthy", "content_bundle_id"], name: "idx_worthy_needs_bundle", where: "((garrylist_worthy = true) AND (content_bundle_id IS NULL))"
    t.index ["in_reply_to_id"], name: "index_x_posts_on_in_reply_to_id"
    t.index ["post_id"], name: "index_x_posts_on_post_id"
    t.index ["processing_attempted_at"], name: "index_x_posts_on_processing_attempted_at"
    t.index ["processing_step"], name: "index_x_posts_on_processing_step"
    t.index ["quoted_id"], name: "index_x_posts_on_quoted_id"
    t.index ["reposted_id"], name: "index_x_posts_on_reposted_id"
    t.index ["tweet_id"], name: "index_x_posts_on_tweet_id", unique: true
    t.index ["x_account_id", "classified_at"], name: "idx_eligible_unclassified", where: "(x_account_id IS NOT NULL)"
    t.index ["x_account_id", "tweeted_at"], name: "index_x_posts_on_x_account_id_and_tweeted_at"
    t.index ["x_account_id"], name: "index_x_posts_on_x_account_id"
  end

  add_foreign_key "active_storage_attachments", "active_storage_blobs", column: "blob_id"
  add_foreign_key "active_storage_variant_records", "active_storage_blobs", column: "blob_id"
  add_foreign_key "applicant_screenings", "users"
  add_foreign_key "article_crawls", "content_sources"
  add_foreign_key "article_crawls", "crawl_runs"
  add_foreign_key "article_views", "posts"
  add_foreign_key "article_views", "users"
  add_foreign_key "ballot_measures", "elections"
  add_foreign_key "ballot_measures", "jurisdictions"
  add_foreign_key "candidacies", "people"
  add_foreign_key "candidacies", "races"
  add_foreign_key "candidates", "races"
  add_foreign_key "chat_conversations", "users"
  add_foreign_key "chat_messages", "chat_conversations"
  add_foreign_key "comments", "comments", column: "parent_id"
  add_foreign_key "comments", "posts"
  add_foreign_key "comments", "users"
  add_foreign_key "content_bundle_items", "content_bundles"
  add_foreign_key "content_bundle_items", "content_sources"
  add_foreign_key "content_bundles", "content_sources", column: "root_content_source_id"
  add_foreign_key "content_chunks", "content_media", column: "content_media_id"
  add_foreign_key "content_chunks", "content_sources"
  add_foreign_key "content_media", "content_media", column: "duplicate_of_id"
  add_foreign_key "content_media", "content_media", column: "thumbnail_id"
  add_foreign_key "content_media", "content_sources"
  add_foreign_key "content_sources", "content_sources", column: "parent_content_source_id"
  add_foreign_key "content_sources", "organizations"
  add_foreign_key "content_sources", "pdf_hosted_files"
  add_foreign_key "content_sources", "publications"
  add_foreign_key "crawl_runs", "publications"
  add_foreign_key "digest_emails", "digest_runs"
  add_foreign_key "digest_emails", "users"
  add_foreign_key "digest_replies", "digest_emails"
  add_foreign_key "digest_replies", "users"
  add_foreign_key "districts", "jurisdictions"
  add_foreign_key "donation_receipts", "users"
  add_foreign_key "elections", "jurisdictions"
  add_foreign_key "email_events", "users"
  add_foreign_key "highlight_sets", "content_media", column: "content_media_id"
  add_foreign_key "highlight_sets", "users"
  add_foreign_key "incumbents", "districts"
  add_foreign_key "incumbents", "offices"
  add_foreign_key "incumbents", "people"
  add_foreign_key "jurisdictions", "jurisdictions", column: "parent_id"
  add_foreign_key "memberships", "users"
  add_foreign_key "offices", "jurisdictions"
  add_foreign_key "permaslugs", "posts"
  add_foreign_key "post_bundle_associations", "content_bundles"
  add_foreign_key "post_bundle_associations", "posts"
  add_foreign_key "post_classifications", "channels", on_delete: :cascade
  add_foreign_key "post_classifications", "posts"
  add_foreign_key "posts", "content_bundles"
  add_foreign_key "posts", "content_media", column: "featured_content_media_id"
  add_foreign_key "posts", "users", column: "author_id"
  add_foreign_key "processing_runs", "posts"
  add_foreign_key "processing_runs", "users"
  add_foreign_key "publications", "organizations"
  add_foreign_key "races", "candidates", column: "gl_endorsed_candidate_id"
  add_foreign_key "races", "districts"
  add_foreign_key "races", "elections"
  add_foreign_key "races", "offices"
  add_foreign_key "races", "races", column: "primary_race_id"
  add_foreign_key "sessions", "users"
  add_foreign_key "social_connections", "users"
  add_foreign_key "stripe_payments", "users"
  add_foreign_key "tweet_links", "content_sources", column: "linked_content_id"
  add_foreign_key "tweet_links", "content_sources", column: "tweet_id"
  add_foreign_key "tweet_links", "x_accounts"
  add_foreign_key "user_channel_preferences", "channels", on_delete: :cascade
  add_foreign_key "user_channel_preferences", "users"
  add_foreign_key "user_memories", "channels", on_delete: :nullify
  add_foreign_key "user_memories", "users"
  add_foreign_key "user_organization_matches", "organizations"
  add_foreign_key "user_organization_matches", "users"
  add_foreign_key "user_political_profiles", "users"
  add_foreign_key "x_accounts", "organizations"
  add_foreign_key "x_posts", "channels", on_delete: :nullify
  add_foreign_key "x_posts", "content_bundles"
  add_foreign_key "x_posts", "content_sources"
  add_foreign_key "x_posts", "posts"
  add_foreign_key "x_posts", "x_accounts"
  add_foreign_key "x_posts", "x_posts", column: "in_reply_to_id"
  add_foreign_key "x_posts", "x_posts", column: "quoted_id"
  add_foreign_key "x_posts", "x_posts", column: "reposted_id"
end
