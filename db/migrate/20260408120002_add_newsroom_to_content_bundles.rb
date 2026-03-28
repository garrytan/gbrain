# frozen_string_literal: true

class AddNewsroomToContentBundles < ActiveRecord::Migration[8.1]
  def up
    add_reference :content_bundles, :newsroom, null: true, foreign_key: true

    gl = Newsroom.find_by(slug: "garrys-list")
    if gl
      ContentBundle.where(newsroom_id: nil).update_all(newsroom_id: gl.id)
    end
  end

  def down
    remove_reference :content_bundles, :newsroom
  end
end
