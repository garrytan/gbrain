class DeleteVoiceOfSanDiegoContentSources < ActiveRecord::Migration[8.1]
  def up
    # Clean up orphaned content sources from deleted Voice of San Diego publication.
    # These have source_urls matching voiceofsandiego.org and no publication_id
    # (nullified when the publication was destroyed in the previous migration).
    ContentSource.where("source_url LIKE ?", "%voiceofsandiego.org%").destroy_all
  end

  def down
    # Not reversible — content would need to be re-crawled
  end
end
