class Jurisdiction < ApplicationRecord
  # == Data Documentation ==
  # Jurisdiction.
  #
  # == Key Columns ==
  # code: string.
  # is_consolidated_city_county: boolean (nullable).
  # jurisdiction_type: string (nullable).
  # metadata: jsonb (nullable).
  # name: string.
  # parent_id: integer (nullable).
  # voting_methods: jsonb (nullable).

  belongs_to :parent, class_name: "Jurisdiction", optional: true
  has_many :children, class_name: "Jurisdiction", foreign_key: :parent_id, dependent: :destroy
  has_many :offices, dependent: :destroy
  has_many :districts, dependent: :destroy
  has_many :elections, dependent: :destroy
  has_many :ballot_measures, dependent: :destroy

  validates :code, presence: true, uniqueness: true
  validates :name, presence: true

  JURISDICTION_TYPES = %w[federal state county municipal regional].freeze
  validates :jurisdiction_type, inclusion: { in: JURISDICTION_TYPES }, allow_nil: true

  scope :federal, -> { where(jurisdiction_type: "federal") }
  scope :states, -> { where(jurisdiction_type: "state") }
  scope :counties, -> { where(jurisdiction_type: "county") }
  scope :municipalities, -> { where(jurisdiction_type: "municipal") }

  def to_s
    name
  end

  def full_hierarchy
    parent ? "#{parent.full_hierarchy} > #{name}" : name
  end
end
