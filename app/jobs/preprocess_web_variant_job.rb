# Pre-generates the web-optimized image variant (1200px, format-aware compression)
# for a ContentMedia photo. Queued automatically when a file is attached to a
# ContentMedia photo record (via ActiveStorage::Attachment callback in
# config/initializers/active_storage_web_variant.rb).
#
# This prevents cold-start latency on first page view by generating the variant
# in the background right after ingestion/upload.
#
# Safe to call multiple times — .variant().processed is a no-op if variant exists.
class PreprocessWebVariantJob < ApplicationJob
  queue_as :low

  def proctitle_description
    "PreprocessWebVariantJob(ContentMedia##{arguments.first})"
  end

  def perform(content_media_id)
    media = ContentMedia.find_by(id: content_media_id)
    return unless media
    media.preprocess_web_variant!
  end
end
