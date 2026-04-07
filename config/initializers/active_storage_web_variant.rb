# Auto-queue web-optimized variant generation when a file is attached to a
# ContentMedia photo. Hooks into ActiveStorage::Attachment.after_create_commit
# so it fires exactly once per file.attach() call, regardless of the ingestion
# path (x:ingest, admin upload, backfill tasks, etc.).
#
# The job runs on the default queue with Priority::Admin::Waiting (20).
Rails.application.config.after_initialize do
  ActiveStorage::Attachment.class_eval do
    after_create_commit :queue_web_variant_for_content_media

    private

    def queue_web_variant_for_content_media
      return unless record.is_a?(ContentMedia)
      return unless name == "file"  # Only the main file attachment, not other associations
      return unless record.photo?
      PreprocessWebVariantJob.perform_later(record.id)
    end
  end
end
