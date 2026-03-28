class User < ApplicationRecord
  GARRY_TAN_EMAIL = "garry@garryslist.org".freeze
  EMAIL_FREQUENCIES = %w[off daily weekly].freeze
  DEFAULT_EMAIL_FREQUENCY = "daily".freeze

  has_secure_password validations: false
  has_one_attached :avatar
  has_neighbors :profile_embedding
  validates :avatar, content_type: %w[image/png image/jpeg image/gif image/webp]

  has_many :newsroom_memberships, dependent: :destroy
  has_many :newsrooms, through: :newsroom_memberships

  has_many :sessions, dependent: :destroy
  has_many :linked_emails, dependent: :destroy
  has_many :login_events, dependent: :destroy
  has_many :device_sightings, dependent: :destroy
  has_many :device_fingerprints, through: :device_sightings
  has_many :posts, foreign_key: :author_id, dependent: :destroy
  has_many :comments, dependent: :destroy
  has_many :comment_subscriptions, dependent: :destroy
  has_many :chat_conversations, dependent: :destroy
  has_one :membership, dependent: :destroy
  has_many :stripe_payments, dependent: :destroy
  has_many :social_connections, dependent: :destroy
  has_one :applicant_screening, dependent: :destroy
  has_many :processing_runs, dependent: :nullify

  # Political profile and memory system
  has_one :political_profile, class_name: "UserPoliticalProfile", dependent: :destroy
  has_many :memories, class_name: "UserMemory", dependent: :destroy
  has_many :organization_matches, class_name: "UserOrganizationMatch", dependent: :destroy
  has_many :matched_organizations, through: :organization_matches, source: :organization
  has_many :channel_preferences, class_name: "UserChannelPreference", dependent: :destroy
  has_many :article_views, dependent: :destroy
  has_many :email_events, dependent: :destroy
  has_many :user_emails, dependent: :destroy
  has_many :user_replies, dependent: :destroy
  has_many :event_invitations, dependent: :destroy
  has_many :action_group_memberships, dependent: :destroy
  has_many :action_groups, through: :action_group_memberships
  has_many :action_group_suggestions, dependent: :destroy
  has_many :action_group_topics, dependent: :destroy
  has_many :action_group_topic_votes, dependent: :destroy
  has_many :digest_emails, -> { where(email_type: "digest") }, class_name: "UserEmail"
  has_many :welcome_emails, -> { where(email_type: "welcome") }, class_name: "UserEmail"
  has_many :response_emails, -> { where(email_type: "response") }, class_name: "UserEmail"
  has_many :digest_replies, class_name: "UserReply"
  has_many :follow_ups, dependent: :destroy
  has_many :user_notes, dependent: :destroy
  has_many :authored_notes, class_name: "UserNote", foreign_key: :author_id, dependent: :nullify
  has_many :article_ideas, dependent: :destroy
  has_many :x_accounts, foreign_key: :writer_id, dependent: :nullify
  has_many :writing_voices, dependent: :destroy
  has_many :writing_contexts, dependent: :destroy
  has_many :voice_lab_runs, dependent: :destroy
  has_many :caused_device_blocks, class_name: "DeviceBlock", foreign_key: :blocked_user_id, dependent: :nullify
  has_many :caused_ip_blocks, class_name: "IpBlock", foreign_key: :blocked_user_id, dependent: :nullify

  generates_token_for :magic_link, expires_in: 15.minutes
  generates_token_for :digest_auth, expires_in: 7.days

  normalizes :email_address, with: ->(e) { e.strip.downcase }

  # Phone number is write-once — only set if currently blank
  def phone_number=(value)
    super if phone_number.blank? && value.present?
  end

  validates :email_address, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :password, presence: true, length: { minimum: 8 }, if: :password_required?
  validates :name, presence: true, on: :update, if: -> { name.present? || membership&.active? }

  validates :email_frequency, inclusion: { in: EMAIL_FREQUENCIES }, allow_nil: true

  scope :admins, -> { where(admin: true) }
  scope :contributing_writers, -> { where(contributing_writer: true) }
  scope :verified, -> { joins(:membership).where(memberships: { status: "active" }) }
  scope :pending_review, -> { joins(:membership).where(memberships: { status: "applied" }) }
  scope :legacy_subscribers, -> { where("signup_metadata->>'signup_source' = ?", "legacy_subscriber") }
  scope :blocked, -> { where.not(blocked_at: nil) }
  scope :not_blocked, -> { where(blocked_at: nil) }
  scope :eligible_for_byline, -> {
    not_blocked
      .where("users.admin = ? OR users.id IN (?)", true, Membership.where.not(status: "rejected").select(:user_id))
      .where.not(name: [nil, ""])
      .order(:name)
  }
  # Users with social connections that have profile images, but no avatar attached yet
  scope :avatar_scrapable, -> {
    where.not(id: ActiveStorage::Attachment.where(record_type: "User", name: "avatar").select(:record_id))
      .where(id: SocialConnection.active.where.not(profile_image_url: [nil, ""]).select(:user_id))
  }
  scope :discovered, -> { where.not(discovered_via: nil) }
  scope :real, -> { where(discovered_via: nil) }

  # Find users sharing the same IP neighborhood (exact for IPv4, /48 prefix for IPv6).
  # IPv6 /48 = ISP customer assignment, so same /48 = same household.
  scope :sharing_ip_neighborhood, ->(ip) {
    return none if ip.blank?

    if ip.include?(":")
      # IPv6: match on /48 prefix (same ISP customer block)
      where("registration_ip IS NOT NULL AND registration_ip::inet <<= set_masklen(?::inet, 48)::cidr", ip)
        .or(where("last_sign_in_ip IS NOT NULL AND last_sign_in_ip::inet <<= set_masklen(?::inet, 48)::cidr", ip))
    else
      # IPv4: exact match
      where(registration_ip: ip).or(where(last_sign_in_ip: ip))
    end
  }

  belongs_to :blocked_by, class_name: "User", optional: true
  belongs_to :merged_into, class_name: "User", optional: true

  def self.garry_tan
    find_by(email_address: GARRY_TAN_EMAIL)
  end

  def garry_tan?
    email_address == GARRY_TAN_EMAIL
  end

  # ─── admin rating & engagement tier ───────────────────────
  #
  #   user_notes (rated)
  #        │
  #        ▼
  #   admin_rating ── weighted avg (Garry 3x) ── default 3.0
  #        │
  #        ▼
  #   engagement_tier ── :negative / :neutral / :positive
  #
  GARRY_WEIGHT = 3
  DEFAULT_ADMIN_RATING = 3.0

  def admin_rating
    @admin_rating ||= begin
      rated = if user_notes.loaded?
                user_notes.select { |n| n.rating.present? }
      else
                user_notes.where.not(rating: nil).includes(:author)
      end
      return DEFAULT_ADMIN_RATING if rated.empty?

      total_weight = 0.0
      weighted_sum = 0.0
      rated.each do |note|
        w = note.author&.email_address == GARRY_TAN_EMAIL ? GARRY_WEIGHT : 1
        weighted_sum += note.rating * w
        total_weight += w
      end
      (weighted_sum / total_weight).round(1)
    end
  end

  def engagement_tier
    avg = admin_rating
    return :negative if avg <= 2.0
    return :positive if avg >= 4.0
    :neutral
  end

  def display_name
    name.presence || email_address
  end

  def member?
    membership&.active? || membership&.approved?
  end

  def pending_review?
    membership&.applied?
  end

  def admin?
    admin
  end

  def email_bounced?
    EmailEvent.bounced?(email_address)
  end

  def blocked?
    blocked_at.present?
  end

  def merged?
    merged_at.present?
  end

  def discovered?
    discovered_via.present?
  end

  def block!(by:)
    update!(blocked_at: Time.current, blocked_by: by)
    sessions.destroy_all
  end

  def unblock!
    update!(blocked_at: nil, blocked_by: nil)
  end


  def membership_expired?
    membership&.expires_at.present? && membership.expires_at < Time.current
  end

  def lifetime_member?
    membership&.lifetime?
  end

  def self.find_or_create_from_oauth(auth_hash)
    user = find_by(provider: auth_hash[:provider], uid: auth_hash[:uid])
    return user if user

    user = find_by(email_address: auth_hash[:email])
    if user
      attrs = { provider: auth_hash[:provider], uid: auth_hash[:uid] }
      if user.discovered?
        attrs.merge!(
          discovered_via: nil, discovered_at: nil,
          force_password_reset: false,
          email_frequency: user.email_frequency == "off" ? DEFAULT_EMAIL_FREQUENCY : user.email_frequency
        )
      end
      user.update!(attrs)
      return user
    end

    create!(
      email_address: auth_hash[:email],
      name: auth_hash[:name],
      provider: auth_hash[:provider],
      uid: auth_hash[:uid],
      password: SecureRandom.hex(32)
    )
  end

  # Find a user by any email address (primary or verified linked email).
  # Returns nil if no match found.
  def self.find_by_any_email(email)
    normalized = email.to_s.strip.downcase
    return nil if normalized.blank?

    find_by(email_address: normalized) ||
      LinkedEmail.verified.find_by(email: normalized)&.user
  end

  # Find a user by OAuth provider+uid (primary or verified linked email).
  # Returns nil if no match found.
  def self.find_by_any_oauth(provider:, uid:)
    return nil if provider.blank? || uid.blank?

    find_by(provider: provider, uid: uid) ||
      LinkedEmail.verified.find_by(provider: provider, uid: uid)&.user
  end

  # All email addresses for this user (primary + verified linked).
  def all_emails
    [email_address] + linked_emails.verified.pluck(:email)
  end

  def completing_signup!
    @completing_signup = true
  end

  def needs_password?
    password_digest.blank? && provider.blank?
  end

  def ensure_political_profile
    political_profile || create_political_profile!
  end

  # Apply geocode result from AddressGeocodeService to user fields.
  # Single source of truth for "geocode result → user fields".
  def update_from_geocode_result(result)
    sf_supervisor = result[:districts]["sf_supervisor"]&.to_i
    sf_supervisor = nil if sf_supervisor == 0

    update!(
      address_1: result[:address_1],
      city: result[:city],
      state: result[:state],
      country: result[:country] || "US",
      county: result[:county],
      latitude: result[:lat],
      longitude: result[:lng],
      districts: result[:districts],
      ocd_ids: result[:ocd_ids] || [],
      primary_district_type: result[:primary_district_type],
      primary_district_code: result[:primary_district_code],
      supervisor_district: sf_supervisor
    )
  end

  # Returns the casual first name for greeting.
  # Prefers Haiku-extracted first_name_extracted (handles cultural names,
  # titles like "Dr.", compound names like "J. Robert Oppenheimer" → "Robert").
  # Falls back to simple split on whitespace.
  def first_name
    first_name_extracted.presence || name.to_s.split.first
  end

  # Set registration IP from request context on first creation
  before_create :set_registration_ip

  # Flag suspicious names across ALL save paths (OAuth, curl, admin, etc.)
  before_save :check_name_flag, if: :name_changed?

  # Record a UserMemory when name is flagged (audit trail for admins + chat context)
  after_save :record_name_flag_memory, if: -> { saved_change_to_name_flagged? && name_flagged? }

  # Queue first name extraction when name changes
  after_update :extract_first_name_if_name_changed

  # Queue async LLM name validation (catches JS-bypass signups)
  after_commit :validate_name_async, on: [:create, :update], if: -> { saved_change_to_name? && name.present? }

  private

  def set_registration_ip
    self.registration_ip ||= Current.registration_ip
  end

  def check_name_flag
    return unless FeatureFlag.enabled?(:real_name_gate)
    return if name.blank?

    cleaned = name.to_s.strip
    if NameValidationService.non_latin_name?(cleaned)
      self.name_flagged = true
      self.name_flag_reason = "non_latin_name"
      self.name_flagged_at = Time.current
    elsif cleaned.split(/[\s\-]/).size < 2
      self.name_flagged = true
      self.name_flag_reason = "single_name"
      self.name_flagged_at = Time.current
    else
      self.name_flagged = false
      self.name_flag_reason = nil
      self.name_flagged_at = nil
    end
  end

  def record_name_flag_memory
    memories.create!(
      memory_type: "fact",
      category: "behavior",
      content: "User set their name to '#{name}' and it was flagged for review. They confirmed it was their real name.",
      confidence: 90,
      source_context: "name_gate"
    )
  rescue => e
    Rails.logger.error("[User#record_name_flag_memory] Failed for user #{id}: #{e.message}")
  end

  def extract_first_name_if_name_changed
    if saved_change_to_name? && name.present?
      ExtractFirstNameJob.perform_later(id)
    end
  end

  def validate_name_async
    return unless FeatureFlag.enabled?(:real_name_gate)
    ValidateNameJob.perform_later(id, name)
  end

  def password_required?
    return false if provider.present?
    # Skip validation for new users without password (email capture flow)
    return false if new_record? && password_digest.blank? && !@completing_signup
    # Require validation when completing signup or when password is being set/changed
    @completing_signup || password.present?
  end
end
