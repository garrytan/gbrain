class XAccount < ApplicationRecord
  # == Data Documentation ==
  # Tracked X/Twitter account. Controls tweet ingestion pipeline.
  #
  # == Key Columns ==
  # active: boolean (nullable).
  # display_name: string (nullable).
  # is_garry: boolean (nullable).
  # last_synced_at: datetime (nullable).
  # last_tweet_id: string (nullable).
  # metadata: jsonb (nullable).
  # organization_id: integer (nullable).
  # user_id: string (nullable).
  # username: string.
  # writer_id: integer (nullable).

  belongs_to :organization, optional: true
  belongs_to :writer, class_name: "User", optional: true  # contributing writer whose pipeline this feeds
  has_many :tweet_links, dependent: :destroy
  has_many :x_posts, dependent: :destroy
  has_many :newsroom_x_accounts, dependent: :destroy
  has_many :newsrooms, through: :newsroom_x_accounts
  # Subscribed newsrooms whose join row is active. Pipeline fan-out (XIngestionJob,
  # ThreadIngestionService) MUST use this — `newsrooms` returns deactivated joins
  # too, which would route tweets to a newsroom that opted out.
  has_many :active_newsroom_x_accounts, -> { active }, class_name: "NewsroomXAccount"
  has_many :active_newsrooms, through: :active_newsroom_x_accounts, source: :newsroom

  # X (Twitter) handle spec: 1-15 chars, alphanumeric + underscore.
  validates :username, presence: true, uniqueness: true,
    format: { with: /\A[A-Za-z0-9_]{1,15}\z/, message: "must be a valid X handle (letters, numbers, underscore; up to 15 chars)" }

  scope :active, -> { where(active: true) }
  scope :garry, -> { where(is_garry: true) }
  scope :article_sources, -> { where(can_become_root_content_source: true) }

  def self.garry_account
    garry.first
  end

  def affinity_score
    return 100 if is_garry?
    organization&.gl_affinity_score || 0
  end

  def to_s
    "@#{username}"
  end

  def activate!
    update!(active: true) unless active?
    self
  end
end
