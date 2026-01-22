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

ActiveRecord::Schema[8.1].define(version: 2026_01_22_002603) do
  # These are extensions that must be enabled in order to support this database
  enable_extension "pg_catalog.plpgsql"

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

  create_table "ballot_measures", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.bigint "election_id", null: false
    t.integer "gl_position"
    t.text "gl_reasoning"
    t.string "identifier"
    t.text "official_summary"
    t.text "plain_english_summary"
    t.string "title"
    t.datetime "updated_at", null: false
    t.index ["election_id"], name: "index_ballot_measures_on_election_id"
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

  create_table "chat_conversations", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.integer "message_count"
    t.string "title"
    t.datetime "updated_at", null: false
    t.bigint "user_id", null: false
    t.index ["user_id"], name: "index_chat_conversations_on_user_id"
  end

  create_table "chat_messages", force: :cascade do |t|
    t.bigint "chat_conversation_id", null: false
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
    t.date "early_voting_start"
    t.string "jurisdiction"
    t.string "name"
    t.date "registration_deadline"
    t.datetime "updated_at", null: false
  end

  create_table "focus_areas", force: :cascade do |t|
    t.boolean "active", default: true, null: false
    t.datetime "created_at", null: false
    t.text "description"
    t.integer "display_order", default: 0, null: false
    t.string "name", null: false
    t.datetime "updated_at", null: false
    t.index ["display_order"], name: "index_focus_areas_on_display_order"
  end

  create_table "focus_districts", force: :cascade do |t|
    t.boolean "active", default: true, null: false
    t.datetime "created_at", null: false
    t.text "description"
    t.integer "display_order", default: 0, null: false
    t.string "name", null: false
    t.datetime "updated_at", null: false
    t.index ["display_order"], name: "index_focus_districts_on_display_order"
  end

  create_table "posts", force: :cascade do |t|
    t.bigint "author_id", null: false
    t.string "category"
    t.datetime "created_at", null: false
    t.text "image_caption"
    t.datetime "published_at"
    t.string "slug", null: false
    t.string "status", default: "draft", null: false
    t.text "subtitle"
    t.string "title", null: false
    t.datetime "updated_at", null: false
    t.string "visibility", default: "public", null: false
    t.index ["author_id"], name: "index_posts_on_author_id"
    t.index ["slug"], name: "index_posts_on_slug", unique: true
    t.index ["status"], name: "index_posts_on_status"
    t.index ["visibility"], name: "index_posts_on_visibility"
  end

  create_table "races", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.integer "district_number"
    t.string "district_type"
    t.bigint "election_id", null: false
    t.bigint "gl_endorsed_candidate_id"
    t.string "jurisdiction"
    t.string "name"
    t.datetime "updated_at", null: false
    t.index ["election_id"], name: "index_races_on_election_id"
    t.index ["gl_endorsed_candidate_id"], name: "index_races_on_gl_endorsed_candidate_id"
  end

  create_table "sessions", force: :cascade do |t|
    t.datetime "created_at", null: false
    t.string "ip_address"
    t.datetime "updated_at", null: false
    t.string "user_agent"
    t.bigint "user_id", null: false
    t.index ["user_id"], name: "index_sessions_on_user_id"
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

  create_table "users", force: :cascade do |t|
    t.string "address_1"
    t.string "address_2"
    t.boolean "admin", default: false, null: false
    t.string "city"
    t.datetime "created_at", null: false
    t.string "email_address", null: false
    t.string "name"
    t.string "password_digest"
    t.string "provider"
    t.string "state"
    t.integer "supervisor_district"
    t.string "uid"
    t.datetime "updated_at", null: false
    t.string "verification_status", default: "unverified", null: false
    t.string "zip_code"
    t.index ["email_address"], name: "index_users_on_email_address", unique: true
    t.index ["provider", "uid"], name: "index_users_on_provider_and_uid", unique: true, where: "((provider IS NOT NULL) AND (uid IS NOT NULL))"
  end

  add_foreign_key "active_storage_attachments", "active_storage_blobs", column: "blob_id"
  add_foreign_key "active_storage_variant_records", "active_storage_blobs", column: "blob_id"
  add_foreign_key "ballot_measures", "elections"
  add_foreign_key "candidates", "races"
  add_foreign_key "chat_conversations", "users"
  add_foreign_key "chat_messages", "chat_conversations"
  add_foreign_key "comments", "comments", column: "parent_id"
  add_foreign_key "comments", "posts"
  add_foreign_key "comments", "users"
  add_foreign_key "donation_receipts", "users"
  add_foreign_key "posts", "users", column: "author_id"
  add_foreign_key "races", "candidates", column: "gl_endorsed_candidate_id"
  add_foreign_key "races", "elections"
  add_foreign_key "sessions", "users"
end
