# Stores operator-uploaded images (logos, candidate photos) for the ChangeSet
# edit bridge.
#
# Uses ActiveStorage — the SAME S3 bucket + CloudFront CDN that backs every
# other image in Garry's List (ContentMedia#file, Person photos). The local
# filesystem is NOT durable on Fly (a redeploy wipes it), so a logo_url that
# pointed at public/uploads/ would 404 after the next ship. An ActiveStorage
# blob on the :amazon service is permanent and the returned CloudFront URL is
# safe to persist in a logo_url / photo_url column.
#
# Test env uses the :test (Disk) service automatically (config.active_storage
# .service), so this never touches S3 or needs AWS credentials under test.
#
# ─── Flow ──────────────────────────────────────────────────────
#
#   store(io, filename:, content_type:)
#     │
#     ├── validate content_type ∈ ALLOWED
#     ├── read bytes, enforce MAX_BYTES
#     ├── ActiveStorage::Blob.create_and_upload! (→ S3 :amazon / :test Disk)
#     └── return CloudFront URL for blob.key (CdnUrlService), or a Rails
#         blob path when no CDN host is configured (dev/test)
#
class UploadedFileStorage
  class InvalidUpload < StandardError; end

  ALLOWED = {
    "image/jpeg" => "jpg",
    "image/png"  => "png",
    "image/webp" => "webp",
    "image/gif"  => "gif"
  }.freeze

  MAX_BYTES = 8 * 1024 * 1024

  # io: anything responding to #read (UploadedFile tempfile, File, StringIO).
  # Returns an absolute, durable URL string. Raises InvalidUpload on bad input.
  def store(io, content_type:, filename: nil)
    ctype = content_type.to_s.strip.downcase
    ext = ALLOWED[ctype]
    raise InvalidUpload, "Unsupported content type: #{content_type.inspect}" unless ext

    bytes = io.read
    raise InvalidUpload, "Empty file" if bytes.nil? || bytes.empty?
    raise InvalidUpload, "File exceeds #{MAX_BYTES / 1024 / 1024} MB" if bytes.bytesize > MAX_BYTES

    blob = ActiveStorage::Blob.create_and_upload!(
      io: StringIO.new(bytes),
      filename: blob_filename(filename, ext),
      content_type: ctype
    )

    url_for(blob)
  end

  private

  def blob_filename(filename, ext)
    base = File.basename(filename.to_s, ".*").presence || "remote-edit"
    "#{base.parameterize.presence || 'remote-edit'}.#{ext}"
  end

  # CloudFront URL when configured (prod/staging) — the same path
  # ContentMedia#cdn_url uses. Falls back to a Rails-served blob path when no
  # CDN host is set (dev/test) so the upload still resolves locally.
  def url_for(blob)
    CdnUrlService.url(blob.key) ||
      Rails.application.routes.url_helpers.rails_blob_path(blob, only_path: true)
  end
end
