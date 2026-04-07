# Pre-generates image variants for a ContentMedia photo:
#   - web (1200px, WebP) — for hero images and post detail
#   - card (400px, JPEG) — for homepage cards, thumbnails, and emails
#
# Queued automatically when a file is attached to a ContentMedia photo record
# (via ActiveStorage::Attachment callback in config/initializers/active_storage_web_variant.rb).
#
# This prevents cold-start latency on first page view by generating variants
# in the background right after ingestion/upload.
#
# Safe to call multiple times — .variant().processed is a no-op if variant exists.
class PreprocessWebVariantJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def proctitle_description
    "PreprocessWebVariantJob(ContentMedia##{arguments.first})"
  end

  def perform(content_media_id)
    media = ContentMedia.find_by(id: content_media_id)
    return unless media
    media.preprocess_web_variant!
    media.preprocess_card_variant!
  end
end
