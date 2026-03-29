# Frozen snapshot of post content, created before a regeneration overwrites it
# or accumulated during manual admin editing sessions.
#
# Version Lifecycle:
#
#   ┌──────────┐  admin edit  ┌──────────┐  regen     ┌──────────┐
#   │  Gen 1   │ ──────────▶  │  Edited  │ ────────▶  │  Gen 2   │ ◀── Post
#   │ (AI gen) │  manual v1   │  (post)  │  AI v2     │ (AI gen) │
#   └──────────┘  (accum.)    └──────────┘  before     └──────────┘
#        │                         │        overwrite       │
#        │                         ▼                        ▼
#        │                    PostVersion 1            PostVersion 2
#        │                    trigger: manual          trigger: regeneration
#        │                    snapshot: latest edit    snapshot: Gen 1 + edits
#        │                    edit_log: [{at,by,f}]
#        │
#        └── No version on first gen (placeholder "Draft: ..." not worth snapshotting)
#
#   Sub-versions (fact-check corrections):
#
#        PostVersion 2          fact-check     PostVersion 2.1
#        v2, sub_version: 0  ──────────────▶   v2, sub_version: 1
#        trigger: regeneration                  trigger: fact_check
#        (full snapshot)                        (snapshot before corrections applied)
#
#   Sub-version rules:
#     - snapshot_fact_check! reuses current version_number, increments sub_version
#     - snapshot!/record_manual_edit! always create new version_number with sub_version: 0
#     - display_version: "v2" (sub_version 0) or "v2.1" (sub_version > 0)
#
#   Manual versions accumulate edits:
#     - content_snapshot always holds the LATEST manually-edited state
#     - edit_log appends { at:, by_user_id:, changed_fields: [] } per save
#     - Sealed implicitly when a newer non-manual version exists
#
#   Restore flow:
#     1. Snapshot current state (trigger: "restore")
#     2. Copy version fields → post (in transaction)
#     3. Restore channels via save_channel_classifications
#     4. Set generation_status: "edited"
#
class PostVersion < ApplicationRecord
  # == Data Documentation ==
  # PostVersion.
  #
  # == Key Columns ==
  # post_id: integer.
  # version_number: integer.
  # content_snapshot: jsonb.
  # edit_log: jsonb.
  # superseded_by_processing_run_id: integer (nullable).
  # snapshot_trigger: string.
  # generated_at: datetime (nullable).
  # sub_version: integer.
  # edit_plan: jsonb (nullable).
  # initiated_by_user_id: integer (nullable).

  belongs_to :post
  belongs_to :superseded_by_processing_run, class_name: "ProcessingRun", optional: true
  belongs_to :initiated_by_user, class_name: "User", optional: true

  SNAPSHOT_FIELDS = %w[
    title subtitle structured_content research_context outline research_briefing
    image_caption featured_content_media_id featured_image_source_url
    generation_status user_prompt writing_voice_id writing_context_id
  ].freeze

  SNAPSHOT_TRIGGERS = %w[regeneration reingest restore manual fact_check writer_chat].freeze

  validates :version_number, presence: true, uniqueness: { scope: [:post_id, :sub_version] }
  validates :snapshot_trigger, inclusion: { in: SNAPSHOT_TRIGGERS }
  validates :content_snapshot, presence: true

  scope :ordered, -> { order(version_number: :desc, sub_version: :desc) }
  scope :chronological, -> { order(version_number: :asc, sub_version: :asc) }
  scope :select_for_list, -> {
    select(
      :id, :post_id, :version_number, :sub_version, :snapshot_trigger, :edit_log,
      :generated_at, :created_at, :updated_at, :superseded_by_processing_run_id,
      :initiated_by_user_id
    ).select(
      "content_snapshot->>'title' AS snapshot_title",
      "(content_snapshot->>'writing_voice_id')::integer AS snapshot_voice_id",
      "(content_snapshot->>'writing_context_id')::integer AS snapshot_context_id",
      "edit_plan->>'notes_summary' AS plan_summary_text",
      "edit_plan->>'strategy' AS plan_strategy_text",
      "jsonb_array_length(COALESCE(edit_plan->'edits', '[]'::jsonb)) AS plan_edits_count_val"
    )
  }

  # Display label: "v2" for sub_version 0, "v2.1" for sub_version > 0.
  def display_version
    if sub_version > 0
      "v#{version_number}.#{sub_version}"
    else
      "v#{version_number}"
    end
  end

  # ─────────────────────────────────────────────────────────────
  # SNAPSHOT CREATION
  # ─────────────────────────────────────────────────────────────

  # Create a snapshot of the post's current state before it gets overwritten.
  # Uses row-level lock to prevent version_number race with concurrent restore.
  def self.snapshot!(post, trigger:, processing_run: nil, initiated_by_user: nil, edit_plan: nil)
    post.with_lock do
      next_version = (where(post: post).maximum(:version_number) || 0) + 1

      create!(
        post: post,
        version_number: next_version,
        content_snapshot: build_snapshot(post),
        snapshot_trigger: trigger,
        superseded_by_processing_run: processing_run,
        initiated_by_user: initiated_by_user,
        edit_plan: edit_plan,
        generated_at: post.generated_at
      )
    end
  end

  # Record a manual admin edit. Creates or updates an unsealed manual version.
  # Uses row-level lock to prevent lost-update race on edit_log JSONB append.
  def self.record_manual_edit!(post, changed_fields:, user:)
    post.with_lock do
      unsealed = find_unsealed_manual_version(post)

      log_entry = {
        "at" => Time.current.iso8601,
        "by_user_id" => user&.id,
        "changed_fields" => changed_fields
      }

      if unsealed
        unsealed.update!(
          content_snapshot: build_snapshot(post),
          edit_log: unsealed.edit_log + [log_entry]
        )
        unsealed
      else
        next_version = (where(post: post).maximum(:version_number) || 0) + 1

        create!(
          post: post,
          version_number: next_version,
          content_snapshot: build_snapshot(post),
          edit_log: [log_entry],
          snapshot_trigger: "manual",
          generated_at: post.generated_at
        )
      end
    end
  end

  # Snapshot before fact-check corrections are applied.
  # Reuses the current version_number (creating a sub-version like v2.1).
  # If no versions exist yet, defaults to version_number 1.
  def self.snapshot_fact_check!(post, processing_run: nil)
    post.with_lock do
      current_version = where(post: post).maximum(:version_number) || 1
      next_sub = (where(post: post, version_number: current_version).maximum(:sub_version) || 0) + 1

      create!(
        post: post,
        version_number: current_version,
        sub_version: next_sub,
        content_snapshot: build_snapshot(post),
        snapshot_trigger: "fact_check",
        superseded_by_processing_run: processing_run,
        generated_at: post.generated_at
      )
    end
  end

  # ─────────────────────────────────────────────────────────────
  # RESTORE
  # ─────────────────────────────────────────────────────────────

  # Restore this version's content back to the post.
  # Creates a pre-restore snapshot first (so restore is undoable).
  def restore_to_post!
    ActiveRecord::Base.transaction do
      # Snapshot current state before restoring (undoable)
      self.class.snapshot!(post, trigger: "restore")

      # Copy snapshot fields back to post
      SNAPSHOT_FIELDS.each do |field|
        next unless content_snapshot.key?(field)
        value = content_snapshot[field]

        # FK safety: verify referenced media still exists
        if field == "featured_content_media_id" && value.present?
          value = nil unless ContentMedia.exists?(value)
        end

        post.send("#{field}=", value)
      end

      # Restore channel classifications from snapshot
      if content_snapshot.key?("channel_names") && content_snapshot["channel_names"].present?
        post.post_classifications.destroy_all
        content_snapshot["channel_names"].each do |name|
          channel = Channel.find_by(name: name)
          next unless channel
          post.post_classifications.find_or_create_by!(channel: channel) do |pc|
            pc.confidence = 1.0
            pc.inherited = false
          end
        end
      end

      post.generation_status = "edited"
      post.save!
    end

    post
  end

  # ─────────────────────────────────────────────────────────────
  # QUERY HELPERS
  # ─────────────────────────────────────────────────────────────

  # A manual version is sealed when any newer non-manual version exists.
  def sealed?
    self.class.where(post_id: post_id)
              .where("version_number > ?", version_number)
              .where.not(snapshot_trigger: "manual")
              .exists?
  end

  # ─────────────────────────────────────────────────────────────
  # CONVENIENCE ACCESSORS
  # ─────────────────────────────────────────────────────────────

  def title
    content_snapshot["title"]
  end

  def tldr
    content_snapshot.dig("structured_content", "tldr")
  end

  def body
    content_snapshot.dig("structured_content", "body")
  end

  def confidence
    content_snapshot.dig("structured_content", "meta", "confidence")
  end

  def body_length
    body&.length || 0
  end

  def channel_names
    content_snapshot["channel_names"] || []
  end

  # ─────────────────────────────────────────────────────────────
  # PLAN ACCESSORS
  # ─────────────────────────────────────────────────────────────

  def plan_summary
    edit_plan&.dig("notes_summary")
  end

  def plan_strategy
    edit_plan&.dig("strategy")
  end

  def plan_edits_count
    edit_plan&.dig("edits")&.length || 0
  end

  # ─────────────────────────────────────────────────────────────
  # PROCESSING RUN DELEGATION
  # These fields live on the linked ProcessingRun, not in content_snapshot.
  # We excluded them from the snapshot to avoid duplicating ~30-50KB per version.
  # The ProcessingRun FK preserves the full diagnostic chain.
  # ─────────────────────────────────────────────────────────────

  def generation_prompt
    superseded_by_processing_run&.generation_prompt
  end

  def generation_response
    superseded_by_processing_run&.generation_response
  end

  def research_prompt
    superseded_by_processing_run&.research_prompt
  end

  def research_response
    superseded_by_processing_run&.research_response
  end

  # ─────────────────────────────────────────────────────────────
  # PRIVATE
  # ─────────────────────────────────────────────────────────────

  private

  # Build content_snapshot hash from current post state.
  # Shared by snapshot! and record_manual_edit! (DRY).
  def self.build_snapshot(post)
    snapshot = {}
    SNAPSHOT_FIELDS.each do |field|
      snapshot[field] = post.send(field)
    end
    snapshot["channel_names"] = post.channels.pluck(:name)
    snapshot
  end

  # Find the latest manual PostVersion that hasn't been sealed by a newer non-manual version.
  def self.find_unsealed_manual_version(post)
    latest_manual = where(post: post, snapshot_trigger: "manual").order(version_number: :desc).first
    return nil unless latest_manual

    # Sealed if any newer non-manual version exists
    newer_non_manual = where(post_id: post.id)
                         .where("version_number > ?", latest_manual.version_number)
                         .where.not(snapshot_trigger: "manual")
                         .exists?

    newer_non_manual ? nil : latest_manual
  end

  private_class_method :build_snapshot, :find_unsealed_manual_version
end
