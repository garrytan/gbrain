# Generic operator image upload for the edit bridge.
#
# POST /api/uploads  { file: <multipart image> }  →  { url: "https://<cdn>/..." }
#
# An operator attaches an image in the harness chat; the host stores it
# here (ActiveStorage → S3, the same bucket + CloudFront CDN as every other
# GL image) and gets back a stable, durable URL. The brain can then be told
# "use that image as the logo for org X" and propose a change set whose
# logo_url/photo_url is this URL — no change set needed up front, no
# per-card upload. Requires `change_sets:write` (the host's confirm
# credential).
class Api::UploadsController < Api::BaseController
  include ChangeSetApiAuthenticatable

  before_action :require_write!, only: :create

  def create
    file = params[:file]
    unless file.respond_to?(:tempfile)
      return render json: { status: "error", message: "file is required (multipart upload)" },
                    status: :unprocessable_entity
    end

    # Magic-number sniff the bytes — never trust the client Content-Type
    # (Brad security audit M4). UploadedFileStorage then validates the
    # sniffed type against its image allowlist.
    sniffed = Marcel::MimeType.for(file.tempfile, name: file.original_filename)
    file.tempfile.rewind
    url = UploadedFileStorage.new.store(file.tempfile, content_type: sniffed,
                                                       filename: file.original_filename)

    render json: { status: "ok", url: url }
  rescue UploadedFileStorage::InvalidUpload => e
    render json: { status: "error", message: e.message }, status: :unprocessable_entity
  rescue => e
    render_internal_error(e, :upload)
  end
end
