class RemoveVoiceOfSanDiegoPublication < ActiveRecord::Migration[8.1]
  def up
    pub = Publication.find_by(slug: "voice-of-san-diego")
    pub&.destroy!
  end

  def down
    # Not reversible — publication would need to be re-seeded
  end
end
