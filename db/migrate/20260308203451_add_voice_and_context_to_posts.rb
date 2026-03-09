class AddVoiceAndContextToPosts < ActiveRecord::Migration[8.1]
  def change
    add_reference :posts, :writing_voice, foreign_key: true, null: true
    add_reference :posts, :writing_context, foreign_key: true, null: true
  end
end
