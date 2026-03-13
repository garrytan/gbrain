# frozen_string_literal: true

class AddUniqueIndexVideoGensXPostId < ActiveRecord::Migration[8.1]
  def change
    # Remove the plain btree index added by the v0.2 migration
    remove_index :video_gens, :x_post_id

    # Add partial unique index — prevents TOCTOU race in ProcessJob#maybe_create_video_gen
    add_index :video_gens, :x_post_id, unique: true, where: "x_post_id IS NOT NULL",
              name: "index_video_gens_on_x_post_id_unique"
  end
end
