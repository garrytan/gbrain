class User < ApplicationRecord
  # == Data Documentation ==
  # Core user record. Every signup creates a User + Membership pair. No status
  # column — verification is delegated to membership.active? via User#verified?.
  #
  # == Key Columns ==
  # email_address: Primary login email, unique. Used for magic link auth.
  # name: Display name. Nullable (set on update, not creation).
  # first_name_extracted: LLM-extracted first name for personalization.
  # admin: Boolean (default: false). Admin panel access. NOT the same as membership status.
  # password_digest: bcrypt hash. Nullable (magic link users have no password).
  # email_frequency: "off" | "daily" | "weekly". Digest delivery preference. Default: "daily".
  # email_verified_at: Timestamp. Set when user clicks magic link or verifies email.
  # accepted_tos_at: Timestamp. Terms of service acceptance.
  # signup_metadata: JSONB {signup_source: String, referrer: String?, utm_campaign: String?,
  #   utm_source: String?, utm_medium: String?, utm_term: String?}.
  # districts: JSONB {district_type: district_number}. Legacy district matching. See ocd_ids.
  # location_history: JSONB Array of past address snapshots [{address, city, state, zip, timestamp}].
  # ocd_ids: Text (serialized JSONB). Open Civic Data division IDs for ballot matching.
  #   Format: {"ocd-division/country:us/state:ca": true, ...}. Used by election data matching.
  # profile_embedding: Vector (1536-dim OpenAI embedding). For neighbor/similarity search.
  # address_1, address_2, city, state, zip_code, county, country: Mailing address fields.
  #   country defaults to "US". Used for geocoding → latitude/longitude.
  # latitude, longitude: Geocoded from address. Powers the members map.
  # primary_district_type, primary_district_code: Legacy district matching. See ocd_ids.
  # supervisor_district: Integer. SF supervisor district number (legacy).
  # x_handle, instagram_handle, threads_handle: Social media handles (no @ prefix).
  # provider, uid: OAuth provider info (google, x, linkedin). Nullable for email-only signups.
  # public_profile: Boolean (default: true). Whether profile is visible to other members.
  # blocked_at: Timestamp. When this user was blocked. Independent of membership.status.
  # blocked_by_id: FK → User (self-ref). The admin who blocked this user.
  # discovered_via: String, nullable. nil = real signup. Present = API-discovered user (not real).
  # discovered_at: Timestamp. When API discovery happened.
  # force_password_reset: Boolean (default: false). Forces password change on next login.
  # comment_notifications: Boolean (default: true). Email on comment replies.
  # event_notifications: Boolean (default: true). Email for events.
  # comments_require_approval: Boolean (default: false). Manual comment approval gate.
  # date_of_birth: Date. Optional, for age verification.
  # registration_ip: String. IP at signup. Used for IP neighborhood matching.
  # last_sign_in_ip: String. Most recent login IP.
  # sign_in_count: Integer (default: 0). Total login count.
  # last_sign_in_at: Timestamp. Most recent login.
  # last_digest_sent_at: Timestamp. When last digest email was sent to this user.
  # contributing_writer: Boolean (default: false). Can author posts directly.
  # name_flagged: Boolean (default: false). Name flagged for review (fake/inappropriate).
  # name_flag_reason: String. Why the name was flagged.
  # name_flagged_at: Timestamp. When name was flagged.
  # merged_into_id: FK → User (self-ref). Account this user was merged into.
  # merged_at: Timestamp. When the merge happened.
  # elected_official: Boolean (default: false). User is a known elected official.
  # elected_official_office: Text. Office or position (e.g. "Supervisor", "Mayor", "Candidate").
  # elected_official_jurisdiction: Text. Jurisdiction (e.g. "San Francisco, CA").
  # member_of_press: Boolean (default: false). User is a journalist/media member.
  # press_outlet: Text. Publication or outlet name (e.g. "SF Chronicle", "KQED").
  # press_role: Text. Role at the outlet (e.g. "Reporter", "Editor").
  # phone_number: String. Write-once (setter silently ignores if already set).
  # data_sharing_opt_out: JSONB, nullable. Records CCPA-style opt-outs from the
  #   three sharing practices in app/views/pages/privacy.html.erb (C.7 similar-
  #   viewpoint partners, D advertising partners, E sale of personal info).
  #   Shape: {requested_at, source, categories: [String], verbatim}. Valid
  #   category keys are defined in DATA_SHARING_OPT_OUT_CATEGORIES — treat that
  #   constant as the source of truth. nil = no opt-out on file.
  #   Use #data_sharing_opt_out? and #opted_out_of_data_sharing_category?(key).
  #
  # == Quirks ==
  # - verified? delegates to membership&.active? — there is NO boolean on users
  # - blocked_at/blocked_by_id are INDEPENDENT of membership.status = "blocked"
  # - discovered_via: nil = real signup, present = API-discovered (scope :real vs :discovered)
  # - phone_number: write-once (setter silently ignores if value already present)
  # - avatar: ActiveStorage (stored in active_storage_blobs/attachments, NOT this table)
  # - profile_embedding: 1536-dim vector, query via has_neighbors gem
  # - ocd_ids: stored as Text but is actually serialized JSON hash
  # - admin_rating: computed weighted average from user_notes (Garry 3x weight), NOT a column
  #
  # == Non-Standard FKs ==
  # blocked_by_id → User (self-ref, the admin who blocked this user)
  # merged_into_id → User (self-ref, account this user merged into)
  # On other models: posts.author_id, memberships.approved_by_id,
  #   content_sources.writer_id, x_threads.created_by_id, x_threads.posted_by_id

  GARRY_TAN_EMAIL = "garry@garryslist.org".freeze
  EMAIL_FREQUENCIES = %w[off daily weekly].freeze
  DEFAULT_EMAIL_FREQUENCY = "daily".freeze

  # Data-sharing opt-out categories. Mirror the three named sections of
  # app/views/pages/privacy.html.erb that invite users to email info@ to opt out.
  DATA_SHARING_OPT_OUT_CATEGORIES = %w[
    advertising_partners
    sale_of_personal_info
    similar_viewpoint_partners
  ].freeze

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
  # Short-lived service token minted on the Fly machine for headless
  # browser agents and CI. Trust root is "can run rails on this box";
  # the user binding is audit-only metadata — admin / blocked checks
  # are intentionally NOT enforced because the redeem only sets a
  # signed `agent_pass` cookie that bypasses the outlet gate, it
  # doesn't authenticate anyone or grant any user-level capability.
  # See docs/AGENTS.md, Agents::SessionsController, lib/tasks/agents.rake.
  AGENT_SESSION_TOKEN_EXPIRES_IN = 30.minutes
  generates_token_for :agent_session, expires_in: AGENT_SESSION_TOKEN_EXPIRES_IN

  normalizes :email_address, with: ->(e) { e.strip.downcase }
  normalizes :canonical_email, with: ->(e) { e.strip.downcase }

  before_validation :set_canonical_email

  # Phone number is write-once — only set if currently blank
  def phone_number=(value)
    super if phone_number.blank? && value.present?
  end

  def data_sharing_opt_out?
    data_sharing_opt_out.present?
  end

  def opted_out_of_data_sharing_category?(category)
    Array(data_sharing_opt_out&.dig("categories")).include?(category.to_s)
  end

  validates :email_address, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :canonical_email, presence: true
  validates :canonical_email, uniqueness: true, unless: -> { blocked_at.present? || merged_at.present? }
  validate :canonical_email_not_on_other_linked_emails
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
    !blocked? && (membership&.active? || membership&.approved?)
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

  # Single source of truth for the "what kind of account is this?" pill that
  # renders in event admin views. Returns one of:
  #   :member       — approved/active membership, unblocked
  #   :applicant    — account with an in-flight application (applied)
  #   :non_member   — real account with no active membership (or rejected)
  #   :unknown      — shadow user auto-created from a webhook; never logged in
  #
  # This is display-only — it does not gate any permission. For permission
  # decisions use #member?, #admin?, or the membership directly.
  def display_member_status
    return :unknown if discovered? && sign_in_count.to_i.zero?
    return :member if member?
    return :applicant if membership&.applied?
    :non_member
  end

  def block!(by:)
    update!(blocked_at: Time.current, blocked_by: by)
    membership&.block!
    sessions.destroy_all
  end

  def unblock!
    update!(blocked_at: nil, blocked_by: nil)
    membership&.restore_from_block!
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

    user = find_by(email_address: auth_hash[:email]) ||
           find_by(canonical_email: canonicalize_email(auth_hash[:email]))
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

  # Canonicalize an email address for dedup: strip +suffix (all providers),
  # strip dots and fold googlemail.com → gmail.com (Gmail only).
  #   "g.a.r.r.y+test@gmail.com" → "garry@gmail.com"
  #   "user+tag@example.com"     → "user@example.com"
  GMAIL_DOMAINS = %w[gmail.com googlemail.com].to_set.freeze

  def self.canonicalize_email(email)
    return nil if email.blank?
    normalized = email.to_s.strip.downcase
    local, domain = normalized.split("@", 2)
    return normalized if domain.blank?

    local = local.split("+", 2).first
    if GMAIL_DOMAINS.include?(domain)
      local = local.delete(".")
      domain = "gmail.com"
    end
    "#{local}@#{domain}"
  end

  # Find a user by exact email or canonical match. Use for signup/create paths only.
  # Login/auth paths (magic links, password reset) should use exact match.
  def self.find_by_email_or_canonical(email)
    normalized = email.to_s.strip.downcase
    return nil if normalized.blank?

    find_by(email_address: normalized) ||
      find_by(canonical_email: canonicalize_email(normalized))
  end

  # Find a user by any email address (primary or verified linked email).
  # Returns nil if no match found.
  def self.find_by_any_email(email)
    normalized = email.to_s.strip.downcase
    return nil if normalized.blank?
    canonical = canonicalize_email(normalized)

    find_by(email_address: normalized) ||
      find_by(canonical_email: canonical) ||
      LinkedEmail.verified.find_by(email: normalized)&.user ||
      LinkedEmail.verified.find_by(canonical_email: canonical)&.user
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

  def set_canonical_email
    self.canonical_email = self.class.canonicalize_email(email_address)
  end

  def canonical_email_not_on_other_linked_emails
    return if canonical_email.blank?
    # Skip for users being blocked/merged — their email is being transferred to another user
    return if blocked_at.present? || merged_at.present?
    if LinkedEmail.where(canonical_email: canonical_email).where.not(user_id: id).exists?
      errors.add(:email_address, "is too similar to an email already associated with another account")
    end
  end

  def password_required?
    return false if provider.present?
    # Skip validation for new users without password (email capture flow)
    return false if new_record? && password_digest.blank? && !@completing_signup
    # Require validation when completing signup or when password is being set/changed
    @completing_signup || password.present?
  end
end
