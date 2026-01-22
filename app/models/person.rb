class Person < ApplicationRecord
  has_many :candidacies, dependent: :destroy
  has_many :races, through: :candidacies
  has_many :incumbencies, class_name: "Incumbent", dependent: :destroy

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true

  before_validation :generate_slug, on: :create

  PARTIES = %w[democrat republican independent green libertarian no_party_preference].freeze

  scope :with_endorsements, -> { joins(:candidacies).where.not(candidacies: { gl_endorsement: nil }) }

  def to_s
    name
  end

  def current_office
    incumbencies.where(status: "active").first
  end

  def endorsed_candidacies
    candidacies.where(gl_endorsement: :endorsed)
  end

  private

  def generate_slug
    return if slug.present?
    base_slug = name.parameterize
    self.slug = base_slug
    counter = 1
    while Person.exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
