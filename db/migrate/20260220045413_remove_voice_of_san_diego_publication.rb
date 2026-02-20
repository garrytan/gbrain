class RemoveVoiceOfSanDiegoPublication < ActiveRecord::Migration[8.1]
  def up
    pub = Publication.find_by(slug: "voice-of-san-diego")
    return unless pub

    # Writers have FKs from content_sources and article_analyses — nullify before deleting
    writer_ids = Writer.where(publication_id: pub.id).pluck(:id)
    if writer_ids.any?
      ContentSource.where(writer_id: writer_ids).update_all(writer_id: nil)
      ArticleAnalysis.where(writer_id: writer_ids).update_all(writer_id: nil)
      Writer.where(id: writer_ids).delete_all
    end
    pub.destroy!
  end

  def down
    # Not reversible — publication would need to be re-seeded
  end
end
