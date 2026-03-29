# XThread — a thread of tweets promoting a Post on X/Twitter.
#
# Each XThread belongs to a Post and contains a JSONB `tweets` array.
# Threads are designed by an LLM agent (Opus), reviewed/edited in the admin UI,
# then posted to X via the XThreadPostingService.
#
# ─── State Machine ───────────────────────────────────────────────
#
#   ┌─────────┐
#   │  draft   │◄──── unschedule! ────┐
#   └────┬─────┘                      │
#    schedule! │  post_now!     ┌──────┴──────┐
#        │     └──────────────►│             │
#   ┌────▼─────┐               │             │
#   │scheduled │──cron fires──►│   posting   │
#   └──────────┘               └──┬───────┬──┘
#                          success│       │error
#                          ┌──────▼──┐ ┌──▼─────┐
#                          │ posted  │ │ failed  │
#                          └──────┬──┘ └────┬────┘
#                       reset_to │    retry!│
#                       _draft!  │    (resumes from first un-posted tweet)
#                                │          └──► posting
#                                └──► draft (debug: clears x_tweet_ids)
#
# ─── Posting Recovery ────────────────────────────────────────────
#
# When posting fails partway through a thread, tweets already live on X
# (those with x_tweet_id set) are locked and cannot be edited or re-posted.
# retry! resumes from the first tweet without an x_tweet_id.
#
require "twitter-text"

class XThread < ApplicationRecord
  # == Data Documentation ==
  # Thread of tweets promoting a Post on X/Twitter. Designed by LLM (Opus),
  # reviewed in admin UI, posted via XThreadPostingService. One Post can have
  # multiple XThreads (personal + org accounts).
  #
  # == Status Lifecycle: status ==
  # draft → scheduled (schedule!) → posting (cron or post_now!) → posted (success)
  #       ↘ posting (post_now!)                                  ↘ failed (error)
  # scheduled → draft (unschedule!)
  # failed → posting (retry! — resumes from first un-posted tweet)
  # posted → draft (reset_to_draft! — debug only, clears x_tweet_ids)
  #
  # == Status Lifecycle: generation_status ==
  # nil → generating → generated
  #                   ↘ failed
  #
  # == Status Lifecycle ==
  # draft | scheduled | posting | posted | failed | cancelled
  #
  # == Key Columns ==
  # post_id: FK → Post. The article this thread promotes.
  # created_by_id: FK → User (non-standard name). The admin who created it.
  # posted_by_id: FK → User (non-standard name). The admin who triggered posting. Optional.
  # writing_voice_id: FK → WritingVoice. Optional voice profile for LLM generation.
  # tweets: JSONB Array of tweet objects [{text: String, x_tweet_id: String?, media_ids: [String]?}].
  #   NOT an object — jsonb_object_keys() won't work. Each element is a tweet in thread order.
  #   Tweets with x_tweet_id set are "locked" (already posted to X, cannot edit/re-post).
  # alt_tweets: JSONB Array. Alternative tweet set (unused, legacy). Same format as tweets.
  # atoms: JSONB Array. Content atoms extracted from source material for thread design.
  # tool_call_log: JSONB Object {tool_name: [{input: {}, output: {}, timestamp: String}]}.
  #   Records LLM tool calls during agentic thread design.
  # status: String. See lifecycle above. Values: draft, scheduled, posting, posted, failed, cancelled.
  # generation_status: String, nullable. See lifecycle above. Values: generating, generated, failed. nil = not yet generated.
  # posting_mode: String. Values: auto (cron posts when scheduled_at passes), manual (admin clicks post), single (one tweet only).
  # target_account: String. Values: personal (@garrytan), org (@garryslist).
  # scheduled_at: Timestamp. When to auto-post. nil = not scheduled.
  # posted_at: Timestamp. When successfully posted to X.
  # generated_at: Timestamp. When LLM generation completed.
  # generation_started_at: Timestamp. When LLM generation began (for duration tracking).
  # direction: Text. Admin instructions for LLM thread designer.
  # generation_prompt: Text. Full prompt sent to LLM (stored for debugging).
  # generation_response: Text. Raw LLM response (stored for debugging).
  # root_tweet_id: String. X API tweet ID of the first tweet in posted thread. nil = not yet posted.
  # last_error: Text. Error message from most recent posting failure.
  # error_count: Integer. Cumulative posting failure count (default: 0).
  # last_attempted_at: Timestamp. When posting was last attempted.
  # post_to_org: Boolean. Whether to cross-post to org account. DEPRECATED — use target_account instead.
  # org_root_tweet_id: String. DEPRECATED — org cross-post root tweet ID.
  # org_posted_at: Timestamp. DEPRECATED — org cross-post timestamp.
  # org_status: String. DEPRECATED — org cross-post status.
  # org_last_error: Text. DEPRECATED — org cross-post error.
  # auto_approve_post: Boolean. If true, auto-publish the Post when this thread is posted.
  # source_content_hash: String. Hash of source content at generation time. Detects if post changed since thread was designed.
  # max_tweet_chars: Integer. Override max chars per tweet (default: 280).
  # target_tweet_count: Integer. Target number of tweets in thread.
  #
  # == Quirks ==
  # - tweets is a JSONB Array, NOT an object. jsonb_object_keys() will fail.
  # - created_by_id and posted_by_id both point to User (non-standard FK names)
  # - Tweets with x_tweet_id set are "locked" — already live on X, cannot be edited
  # - retry! resumes from first tweet WITHOUT x_tweet_id (partial recovery)
  # - post_to_org, org_* columns are DEPRECATED (legacy single-account model). Use target_account.
  # - generation_status can be nil (not yet generated) — three-state: nil/generating/generated/failed
  # - VOICE_RULES constant is the single source of truth for X writing style
  #
  # == Non-Standard FKs ==
  # created_by_id → User (the admin who created this thread)
  # posted_by_id → User (the admin who triggered posting)

  belongs_to :post
  belongs_to :created_by, class_name: "User"
  belongs_to :posted_by, class_name: "User", optional: true
  belongs_to :writing_voice, optional: true

  STATUSES = %w[draft scheduled posting posted failed cancelled].freeze
  GENERATION_STATUSES = %w[generating generated failed].freeze
  POSTING_MODES = %w[auto manual single].freeze
  TARGET_ACCOUNTS = %w[personal org].freeze

  # Shared voice rules for all X thread LLM prompts (designer, editor, prompt builder).
  # Single source of truth — update here, propagates everywhere.
  VOICE_RULES = <<~VOICE.freeze
    Voice rules for @garrytan on X (from analyzing 983 threads):
    - NO hashtags. Ever.
    - NO AI vocabulary (leverage, landscape, tapestry, delve, navigate, etc.)
    - Short sentences. Written fast and hot. Punchy.
    - Use specific names, numbers, dates — not vague claims
    - Okay to use emoji sparingly (🫡, 🧵)
    - Quote tweets are evidence, not decoration
    - Name villains by name when warranted
    - Mix short punchy tweets (< 50 chars) with longer argument tweets
    - Engagement comes from CONTROVERSY + SPECIFICITY, not from length
    - Sound like a founder who's seen things, not a content marketer
    - First-person is fine. "I" is fine. Opinions are mandatory.
    - URLs count as 23 characters (t.co wrapping)
    - Emojis count as 2 characters each
  VOICE

  # Weighted character count using twitter-text gem (matches X/Twitter exactly).
  # t.co wrapping: all valid URLs → 23 chars. Emoji → 2 chars. CJK → 2 chars.
  def self.weighted_char_count(text)
    return 0 if text.blank?
    Twitter::TwitterText::Validation.parse_tweet(text)[:weighted_length]
  end

  validates :status, inclusion: { in: STATUSES }
  validates :generation_status, inclusion: { in: GENERATION_STATUSES }, allow_nil: true
  validates :posting_mode, inclusion: { in: POSTING_MODES }
  validates :target_account, inclusion: { in: TARGET_ACCOUNTS }
  validates :tweets, presence: true, unless: -> { draft? && tweets == [] }
  validate :status_transition_valid, if: :status_changed?

  # ─── Scopes ──────────────────────────────────────────────────

  scope :drafts, -> { where(status: "draft") }
  scope :scheduled, -> { where(status: "scheduled") }
  scope :posting, -> { where(status: "posting") }
  scope :posted, -> { where(status: "posted") }
  scope :failed, -> { where(status: "failed") }
  scope :cancelled, -> { where(status: "cancelled") }
  scope :ready_to_post, -> { where(status: "scheduled").where("scheduled_at <= ?", Time.current) }
  scope :newest_first, -> { order(created_at: :desc) }
  scope :active, -> { where.not(generation_status: "failed") }
  scope :personal, -> { where(target_account: "personal") }
  scope :org, -> { where(target_account: "org") }
  scope :for_post, ->(post_id) { active.where(post_id: post_id).newest_first }

  # ─── Status Predicates ───────────────────────────────────────

  def draft?() = status == "draft"
  def scheduled?() = status == "scheduled"
  def posting?() = status == "posting"
  def posted?() = status == "posted"
  def failed?() = status == "failed"
  def cancelled?() = status == "cancelled"

  # ─── Target Account Predicates ──────────────────────────────

  def personal?() = target_account == "personal"
  def org?() = target_account == "org"

  # ─── Posting Mode Predicates ────────────────────────────────

  def auto_mode?() = posting_mode == "auto"
  def manual_mode?() = posting_mode == "manual"
  def single_mode?() = posting_mode == "single"

  # ─── State Transitions ──────────────────────────────────────

  MIN_SCHEDULE_LEAD = 5.minutes

  def schedule!(time)
    raise_invalid_transition!("scheduled") unless draft?
    raise ArgumentError, "Must be at least 5 minutes in the future" if time < MIN_SCHEDULE_LEAD.from_now
    update!(status: "scheduled", scheduled_at: time)
  end

  def reschedule!(time)
    raise ArgumentError, "Can only reschedule scheduled threads" unless scheduled?
    raise ArgumentError, "Must be at least 5 minutes in the future" if time < MIN_SCHEDULE_LEAD.from_now
    update!(scheduled_at: time)
  end

  def unschedule!
    raise_invalid_transition!("draft") unless scheduled?
    update!(status: "draft", scheduled_at: nil)
  end

  def post_now!
    raise_invalid_transition!("posting") unless draft? || scheduled? || failed?
    update!(status: "posting", scheduled_at: nil)
  end

  def mark_posting!
    raise_invalid_transition!("posting") unless draft? || scheduled?
    update!(status: "posting")
  end

  def mark_posted!
    raise_invalid_transition!("posted") unless posting?
    update!(status: "posted", posted_at: Time.current)
  end

  def mark_failed!(error)
    raise_invalid_transition!("failed") unless posting?
    update!(
      status: "failed",
      last_error: error.to_s.truncate(2000),
      error_count: error_count + 1,
      last_attempted_at: Time.current
    )
  end

  def retry!
    raise_invalid_transition!("posting") unless failed?
    update!(status: "posting", last_error: nil)
  end

  def cancel!
    raise_invalid_transition!("cancelled") unless draft? || scheduled?
    update!(status: "cancelled")
  end

  # Debug: reset a posted or failed thread back to draft.
  # Clears all posting metadata so the thread can be re-posted.
  def reset_to_draft!
    raise_invalid_transition!("draft") unless posted? || failed?
    tweets_cleaned = tweets.map { |t| t.merge("x_tweet_id" => nil, "posted_at" => nil) }
    update!(
      status: "draft",
      tweets: tweets_cleaned,
      root_tweet_id: nil,
      posted_at: nil,
      last_error: nil,
      error_count: 0,
      posted_by: nil,
      org_root_tweet_id: nil,
      org_posted_at: nil,
      org_status: nil,
      org_last_error: nil
    )
  end

  # ─── Mode Swap ──────────────────────────────────────────────
  # Hash-based 3-mode cache. alt_tweets stores cached tweets
  # keyed by mode name:
  #
  #   alt_tweets = { "auto" => [...], "manual" => [...] }
  #   tweets     = current mode's tweets
  #
  #   swap_posting_mode!("manual"):
  #     1. alt_tweets["auto"] = tweets        (cache current)
  #     2. tweets = alt_tweets.delete("manual") || []
  #     3. posting_mode = "manual"
  #     4. If tweets blank → generation_status = "generating"
  #        (controller dispatches: single → sync compose,
  #         auto/manual → XThreadAutoDesignJob)
  #
  # Old array-format alt_tweets (pre-hash) are treated as empty.

  def swap_posting_mode!(new_mode)
    return if posting_mode == new_mode

    # Build cache hash (graceful: old array format → empty hash)
    cached_modes = (alt_tweets.is_a?(Hash) ? alt_tweets : {}).dup
    cached_modes[posting_mode] = tweets if tweets.present?

    # Restore cached tweets for new mode, or empty
    new_tweets = cached_modes.delete(new_mode)

    attrs = {
      tweets: new_tweets.present? ? new_tweets : [],
      alt_tweets: cached_modes,
      posting_mode: new_mode
    }

    if new_tweets.blank?
      attrs[:generation_status] = "generating"
      attrs[:generation_started_at] = Time.current
    else
      attrs[:generation_status] = "generated"
    end

    update!(attrs)
  end

  # ─── Tweet Helpers ───────────────────────────────────────────

  def tweet_count
    tweets.length
  end

  # URL of the posted thread on X (first tweet).
  # For personal threads: uses posted_by user's X username.
  # For org threads: uses org social connection's username.
  # Returns nil when the relevant connection is missing (no /i/ fallback).
  def thread_url
    return nil unless root_tweet_id.present?

    if org?
      org_conn = find_org_social_connection
      return nil unless org_conn&.uid
      "https://x.com/#{org_conn.uid}/status/#{root_tweet_id}"
    else
      x_username = (posted_by || created_by)&.social_connections&.active&.personal&.x&.first&.uid
      return nil unless x_username
      "https://x.com/#{x_username}/status/#{root_tweet_id}"
    end
  end

  # URL of the org-account thread on X (if dual-posted — legacy).
  def org_thread_url
    return nil unless org_root_tweet_id.present?
    org_conn = find_org_social_connection
    return nil unless org_conn&.uid
    "https://x.com/#{org_conn.uid}/status/#{org_root_tweet_id}"
  end

  # Whether the post content has changed since this thread was generated.
  # Uses content hash to avoid false positives from metadata-only updates.
  def stale?
    return false unless source_content_hash.present?
    return false unless post.structured_content.present?
    current_hash = Digest::SHA256.hexdigest(post.structured_content.to_json)
    current_hash != source_content_hash
  end

  # Tweets that have been posted (have x_tweet_id)
  def posted_tweets
    tweets.select { |t| t["x_tweet_id"].present? }
  end

  # First tweet without x_tweet_id (resume point for retry)
  def first_unposted_tweet_position
    tweet = tweets.find { |t| t["x_tweet_id"].blank? }
    tweet&.dig("position")
  end

  # ─── Generation Helpers ─────────────────────────────────────

  def generating?
    generation_status == "generating"
  end

  def generated?
    generation_status == "generated"
  end

  def generation_failed?
    generation_status == "failed"
  end

  # ─── Media Resolution ───────────────────────────────────────

  # Resolves media_content_media_ids integers to {id, url, content_type} objects.
  # Single query for all media across all tweets (no N+1).
  # Returns tweets unchanged when no media IDs are present.
  def tweets_with_resolved_media
    all_ids = tweets.flat_map { |t| t["media_content_media_ids"] || [] }.uniq
    return tweets if all_ids.empty?

    media_map = ContentMedia.where(id: all_ids).index_by(&:id)
    tweets.map do |tweet|
      ids = tweet["media_content_media_ids"] || []
      tweet.merge(
        "media" => ids.filter_map { |id|
          cm = media_map[id]
          next unless cm
          { "id" => cm.id, "url" => cm.public_url, "content_type" => cm.media_type }
        }
      )
    end
  end

  # ─── Serialization ──────────────────────────────────────────

  # Compact serializer for sidebar thread list (no stale? to avoid N+1).
  def as_json_for_list
    first_tweet = tweets&.first
    base_thread_json.merge(
      tweet_count: tweets&.length || 0,
      first_tweet_preview: first_tweet&.dig("text")&.truncate(80)
    )
  end

  def as_json_for_editor
    base_thread_json.merge(
      post_id: post_id,
      post_title: post.title,
      post_url: "/admin/posts/#{post.to_param}",
      tweets: tweets_with_resolved_media,
      direction: direction,
      scheduled_at: scheduled_at&.iso8601,
      generation_response: generation_response,
      generation_prompt: generation_prompt,
      tool_call_log: tool_call_log,
      generated_at: generated_at&.iso8601,
      root_tweet_id: root_tweet_id,
      last_error: last_error,
      error_count: error_count,
      atoms: atoms,
      avatar_url: posting_avatar_url,
      alt_tweets: alt_tweets,
      max_tweet_chars: max_tweet_chars,
      target_tweet_count: target_tweet_count,
      post_to_org: post_to_org,
      org_status: org_status,
      org_thread_url: org_thread_url,
      org_last_error: org_last_error,
      stale: stale?,
      updated_at: updated_at.iso8601,
      writing_voice_id: writing_voice_id,
      posted_by_id: posted_by_id,
      posted_by_username: posted_by&.social_connections&.active&.personal&.x&.first&.username
    )
  end

  # Org's active X social connection (for posting as @garryslist).
  # Looks up the well-known Garry's List organization directly.
  def self.org_social_connection
    org = Organization.garrys_list
    return nil unless org
    org.social_connections.active.x.first
  end

  private

  # Shared fields between as_json_for_list and as_json_for_editor.
  def base_thread_json
    {
      id: id,
      target_account: target_account,
      status: status,
      generation_status: generation_status,
      posting_mode: posting_mode,
      thread_url: thread_url,
      posted_at: posted_at&.iso8601,
      created_at: created_at.iso8601
    }
  end

  # Instance-level accessor for the org social connection.
  def find_org_social_connection
    self.class.org_social_connection
  end

  # Avatar from the relevant X social connection (for tweet composer preview).
  # Org threads use the org's connection; personal threads use the poster's.
  def posting_avatar_url
    if org?
      find_org_social_connection&.profile_image_url
    else
      poster = posted_by || created_by
      poster&.social_connections&.active&.personal&.x&.first&.profile_image_url
    end
  end

  # Valid forward transitions
  ALLOWED_TRANSITIONS = {
    "draft" => %w[scheduled posting cancelled],
    "scheduled" => %w[draft posting cancelled],
    "posting" => %w[posted failed],
    "posted" => %w[draft],
    "failed" => %w[posting draft],
    "cancelled" => %w[draft]
  }.freeze

  def status_transition_valid
    return if new_record?
    old_status = status_was
    return unless old_status

    allowed = ALLOWED_TRANSITIONS[old_status] || []
    unless allowed.include?(status)
      errors.add(:status, "cannot transition from #{old_status} to #{status}")
    end
  end

  def raise_invalid_transition!(target)
    raise ActiveRecord::RecordInvalid.new(self),
      "Cannot transition XThread##{id} from #{status} to #{target}"
  end
end
