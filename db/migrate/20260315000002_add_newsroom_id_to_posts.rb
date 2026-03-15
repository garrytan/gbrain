# frozen_string_literal: true

class AddNewsroomIdToPosts < ActiveRecord::Migration[8.0]
  def up
    add_reference :posts, :newsroom, null: true, foreign_key: true

    # Backfill: all existing posts belong to GL
    gl = Newsroom.find_by!(slug: "garrys-list")
    execute "UPDATE posts SET newsroom_id = #{gl.id} WHERE newsroom_id IS NULL"

    change_column_null :posts, :newsroom_id, false
  end

  def down
    remove_reference :posts, :newsroom
  end
end
