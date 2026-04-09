# frozen_string_literal: true

class AddNewsroomToChannels < ActiveRecord::Migration[8.1]
  def up
    add_reference :channels, :newsroom, null: true, foreign_key: true

    gl = Newsroom.find_by(slug: "garrys-list")
    if gl
      Channel.where(newsroom_id: nil).update_all(newsroom_id: gl.id)
    end
  end

  def down
    remove_reference :channels, :newsroom
  end
end
