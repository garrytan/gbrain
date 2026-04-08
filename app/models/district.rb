class District < ApplicationRecord
  # == Data Documentation ==
  # District.
  #
  # == Key Columns ==
  # boundary: geography (nullable).
  # code: string.
  # district_type: string.
  # jurisdiction_id: integer.
  # metadata: jsonb (nullable).
  # name: string (nullable).
  # number: integer (nullable).

  belongs_to :jurisdiction, optional: true # DEPRECATED — transitional, will be removed
  has_many :races, dependent: :nullify
  has_many :incumbents, dependent: :nullify

  validates :district_type, presence: true
  validates :code, presence: true
  validates :code, uniqueness: { scope: [:ocd_id, :district_type] }

  DISTRICT_TYPES = %w[supervisor assembly senate congressional dccc bart school_board].freeze
  validates :district_type, inclusion: { in: DISTRICT_TYPES }

  scope :by_type, ->(type) { where(district_type: type) }
  scope :supervisor, -> { where(district_type: "supervisor") }
  scope :assembly, -> { where(district_type: "assembly") }
  scope :senate, -> { where(district_type: "senate") }
  scope :congressional, -> { where(district_type: "congressional") }
  scope :dccc, -> { where(district_type: "dccc") }

  # GIS lookup - find district containing a point
  # boundary is geography type, so we cast the point to geography
  # ST_Covers is preferred over ST_Contains for geography types
  scope :containing_point, ->(lat, lng) {
    where("ST_Covers(boundary, ST_SetSRID(ST_Point(?, ?), 4326)::geography)", lng, lat)
  }

  def to_s
    name || "#{district_type.titleize} #{code}"
  end
end
