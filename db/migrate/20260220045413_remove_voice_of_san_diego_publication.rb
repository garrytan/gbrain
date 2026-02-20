class RemoveVoiceOfSanDiegoPublication < ActiveRecord::Migration[8.1]
  def up
    pub = Publication.find_by(slug: "voice-of-san-diego")
    return unless pub

    # Writers have FK to publications without dependent: :destroy on the association
    Writer.where(publication_id: pub.id).delete_all
    pub.destroy!
  end

  def down
    # Not reversible — publication would need to be re-seeded
  end
end
