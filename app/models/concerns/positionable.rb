module Positionable
  extend ActiveSupport::Concern

  included do
    has_many :page_positions, as: :positionable, dependent: :destroy
  end

  # Pin this item to a specific position on a page.
  # Removes whatever was previously at that position (any type).
  def pin_to_position!(position, page: "homepage")
    position = position.to_i
    valid_positions = PagePosition.positions_for(page)
    raise ArgumentError, "Invalid position: #{position}" unless valid_positions.key?(position)

    PagePosition.transaction do
      PagePosition.where(page: page, position: position).destroy_all
      PagePosition.create!(
        page: page,
        position: position,
        positionable: self,
        pinned_at: Time.current
      )
    end
  end

  # Legacy convenience — pins to position 1 (hero)
  def pin!(page: "homepage")
    pin_to_position!(1, page: page)
  end

  def unpin!(page: "homepage")
    page_positions.where(page: page).destroy_all
  end

  def pinned?(page: "homepage")
    page_positions.where(page: page).exists?
  end

  def pinned_position(page: "homepage")
    page_positions.find_by(page: page)&.position
  end

  def pinned_at(page: "homepage")
    page_positions.find_by(page: page)&.pinned_at
  end

  def pinned_position_name(page: "homepage")
    pos = pinned_position(page: page)
    PagePosition::POSITION_NAMES.dig(page, pos)
  end

  module ClassMethods
    # Get the item at a specific position (delegates to PagePosition)
    def at_position(position, page: "homepage")
      pp = PagePosition.find_by(page: page, position: position, positionable_type: name)
      pp&.positionable
    end
  end
end
