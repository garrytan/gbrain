module Newsrooms
  module Posts
    class MediaUploadsController < Newsrooms::BaseController
      include PostBundleCreation

      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        unless params[:file].present?
          return render json: { error: "No file provided" }, status: :unprocessable_entity
        end

        file = params[:file]
        allowed = %w[image/jpeg image/png image/gif image/webp video/mp4 video/quicktime video/webm application/pdf]
        unless allowed.include?(file.content_type)
          return render json: { error: "Invalid file type" }, status: :unprocessable_entity
        end

        is_pdf = file.content_type == "application/pdf"
        bundle = @post.content_bundle || create_bundle_for_post(@post)

        source = ContentSource.create!(
          newsroom: @post.newsroom,
          source_type: is_pdf ? :pdf_document : :uploaded_image,
          source_url: "upload://#{SecureRandom.uuid}",
          title: file.original_filename,
          crawl_status: is_pdf ? :crawl_pending : :crawl_complete,
          metadata: { "uploaded_by" => current_user.id, "original_filename" => file.original_filename }
        )

        bundle.content_bundle_items.create!(
          content_source: source,
          role: :uploaded_image,
          position: bundle.content_bundle_items.maximum(:position).to_i + 1
        )

        media_type = if is_pdf
          :pdf_page
        elsif file.content_type.start_with?("video/")
          :video
        else
          :photo
        end

        media = source.content_media.create!(
          media_type: media_type,
          processing_status: :downloading,
          metadata: { "source" => "manual_upload" }
        )

        content_hash = Digest::SHA256.hexdigest(file.read)
        file.rewind

        existing = ContentMedia.where.not(id: media.id).find_by(content_hash: content_hash)
        if existing&.extracted_text.present? && !is_pdf
          media.update!(
            content_hash: content_hash,
            duplicate_of_id: existing.id,
            extracted_text: existing.extracted_text,
            visual_description: existing.visual_description,
            processing_status: :complete
          )
          media.file.attach(existing.file.blob)
          source.update!(raw_content: existing.visual_description || existing.extracted_text || (media_type == :video ? "Uploaded video" : "Uploaded image"))
        else
          media.file.attach(io: file, filename: file.original_filename, content_type: file.content_type)
          media.update!(content_hash: content_hash, processing_status: :downloaded)

          if is_pdf
            ProcessUploadedPdfJob.perform_later(media.id)
          else
            ProcessUploadedMediaJob.perform_later(media.id)
          end
        end

        render json: {
          id: media.id,
          url: media.file.attached? ? url_for(media.file) : nil,
          processing_status: media.processing_status
        }
      rescue ActiveRecord::RecordInvalid, ActiveStorage::IntegrityError => e
        Rails.logger.error "[upload_media] #{e.class}: #{e.message}"
        render json: { error: e.message }, status: :unprocessable_entity
      end

      def show
        bundle = @post.content_bundle
        return head :not_found unless bundle

        media = ContentMedia.joins(:content_source)
          .where(content_sources: { id: bundle.content_source_ids })
          .find(params[:id])
        render json: {
          id: media.id,
          url: media.file.attached? ? url_for(media.file) : nil,
          thumbnail_url: media.thumbnail&.file&.attached? ? url_for(media.thumbnail.file) : nil,
          media_type: media.media_type,
          processing_status: media.processing_status,
          extracted_text: media.extracted_text&.truncate(100),
          width: media.metadata&.dig("width"),
          height: media.metadata&.dig("height"),
          last_error: media.last_error,
          generation_error_type: media.metadata&.dig("generation_error_type")
        }
      end
    end
  end
end
