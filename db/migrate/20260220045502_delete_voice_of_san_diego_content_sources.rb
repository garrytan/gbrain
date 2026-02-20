class DeleteVoiceOfSanDiegoContentSources < ActiveRecord::Migration[8.1]
  def up
    # Clean up orphaned content sources from deleted Voice of San Diego publication.
    # These have source_urls matching voiceofsandiego.org and no publication_id
    # (nullified when the publication was destroyed in the previous migration).
    source_ids = ContentSource.where("source_url LIKE ?", "%voiceofsandiego.org%").pluck(:id)
    return if source_ids.empty?

    # Nullify content_bundles.root_content_source_id (no dependent: declaration covers this)
    ContentBundle.where(root_content_source_id: source_ids).update_all(root_content_source_id: nil)

    ContentSource.where(id: source_ids).destroy_all
  end

  def down
    # Not reversible — content would need to be re-crawled
  end
end
