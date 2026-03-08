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
class XThread < ApplicationRecord
  belongs_to :post
  belongs_to :created_by, class_name: "User"
  belongs_to :posted_by, class_name: "User", optional: true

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

  # Weighted character count matching X/Twitter's t.co rules:
  #   - URLs (http/https) → 23 chars (t.co wrapping)
  #   - Emoji (presentation sequences) → 2 chars each
  #   - Everything else → 1 char
  def self.weighted_char_count(text)
    return 0 if text.blank?
    # Replace URLs with 23-char placeholder
    normalized = text.gsub(%r{https?://\S+}, "x" * 23)
    count = 0
    normalized.each_char do |c|
      count += c.match?(/\p{Emoji_Presentation}|\p{Emoji}\uFE0F/) ? 2 : 1
    end
    count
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
    {
      id: id,
      target_account: target_account,
      status: status,
      generation_status: generation_status,
      posting_mode: posting_mode,
      tweet_count: tweets&.length || 0,
      first_tweet_preview: first_tweet&.dig("text")&.truncate(80),
      thread_url: thread_url,
      posted_at: posted_at&.iso8601,
      created_at: created_at.iso8601
    }
  end

  def as_json_for_editor
    {
      id: id,
      post_id: post_id,
      post_title: post.title,
      post_url: "/admin/posts/#{post.to_param}",
      tweets: tweets_with_resolved_media,
      status: status,
      direction: direction,
      target_account: target_account,
      scheduled_at: scheduled_at&.iso8601,
      posted_at: posted_at&.iso8601,
      generation_status: generation_status,
      generation_response: generation_response,
      generation_prompt: generation_prompt,
      tool_call_log: tool_call_log,
      generated_at: generated_at&.iso8601,
      root_tweet_id: root_tweet_id,
      thread_url: thread_url,
      last_error: last_error,
      error_count: error_count,
      atoms: atoms,
      avatar_url: posting_avatar_url,
      posting_mode: posting_mode,
      alt_tweets: alt_tweets,
      max_tweet_chars: max_tweet_chars,
      target_tweet_count: target_tweet_count,
      post_to_org: post_to_org,
      org_status: org_status,
      org_thread_url: org_thread_url,
      org_last_error: org_last_error,
      stale: stale?,
      created_at: created_at.iso8601,
      updated_at: updated_at.iso8601
    }
  end

  # Org's active X social connection (for posting as @garryslist).
  # Looks up the well-known Garry's List organization directly.
  def self.org_social_connection
    org = Organization.garrys_list
    return nil unless org
    org.social_connections.active.x.first
  end

  private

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
