class RemoveDuplicateStoryChannelsIndex < ActiveRecord::Migration[8.0]
  def up
    if index_exists?(:story_channels, [:story_id, :channel_id], name: "index_story_channels_on_story_id_and_channel_id")
      remove_index :story_channels, name: "index_story_channels_on_story_id_and_channel_id"
    end
  end

  def down
    unless index_exists?(:story_channels, [:story_id, :channel_id], name: "index_story_channels_on_story_id_and_channel_id")
      add_index :story_channels, [:story_id, :channel_id], unique: true, name: "index_story_channels_on_story_id_and_channel_id"
    end
  end
end
