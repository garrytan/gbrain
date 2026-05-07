class Admin::CandidacyPhotosController < Admin::BaseController
  ALLOWED_TYPES = %w[image/jpeg image/jpg image/png image/webp image/gif].freeze
  MAX_BYTES = 5.megabytes
  S3_PREFIX = "candidate_photos".freeze

  def update
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:candidacy_id])
    file = params[:photo]

    unless file.respond_to?(:read)
      return respond_with_error("No file provided.")
    end

    unless ALLOWED_TYPES.include?(file.content_type)
      return respond_with_error("Invalid file type (#{file.content_type}). Use JPG, PNG, WEBP, or GIF.")
    end

    if file.size > MAX_BYTES
      return respond_with_error("File too large (#{(file.size / 1024.0 / 1024.0).round(1)}MB). Max 5MB.")
    end

    extension = file.content_type.split("/").last.sub("jpeg", "jpg")
    filename = "#{@candidacy.person.id}-#{SecureRandom.hex(4)}.#{extension}"
    s3_key = "#{S3_PREFIX}/#{filename}"

    blob = ActiveStorage::Blob.create_and_upload!(
      io: file.tempfile,
      filename: filename,
      content_type: file.content_type,
      key: s3_key
    )

    cdn_url = CdnUrlService.url(blob.key) || blob.url
    @candidacy.person.update!(photo_url: cdn_url)

    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election }) }
      format.html { redirect_to admin_election_path(@election), notice: "Updated photo for #{@candidacy.person.name}." }
    end
  end

  def destroy
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:candidacy_id])
    @candidacy.person.update!(photo_url: nil)

    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election }) }
      format.html { redirect_to admin_election_path(@election), notice: "Removed photo for #{@candidacy.person.name}." }
    end
  end

  private

  def respond_with_error(message)
    respond_to do |format|
      format.turbo_stream do
        flash.now[:alert] = message
        render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election })
      end
      format.html { redirect_to admin_election_path(@election), alert: message }
    end
  end
end
