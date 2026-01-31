# Hosts PDFs in S3 for permanence and deduplication
#
# Deduplication strategy:
#   - Primary: content_hash (SHA256 of PDF bytes) - catches same PDF from different URLs
#   - Secondary: source_url - avoids re-downloading same URL
#
# Usage:
#   service = PdfHostingService.new(content_source, verbose: true)
#   service.host!
#
class PdfHostingService
  include VerboseLogging
  include GracefulShutdown

  def kill_file_name
    "pdf"
  end

  attr_reader :source, :verbose

  def initialize(source, verbose: false)
    @source = source
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Host the PDF in S3, deduplicating by content hash
  def host!
    log "[PdfHostingService:ContentSource:#{source.id}].host! - starting"

    # Download PDF to temp file
    temp_file = download_pdf
    return nil unless temp_file

    begin
      # Calculate content hash
      content_hash = Digest::SHA256.file(temp_file.path).hexdigest

      indent do
        log "[PdfHostingService:ContentSource:#{source.id}].host! - hash=#{content_hash[0..11]}..."
      end

      # Check for existing by hash (same PDF, possibly different URL)
      existing_by_hash = PdfHostedFile.find_by(content_hash: content_hash)
      if existing_by_hash
        indent do
          log "[PdfHostingService:ContentSource:#{source.id}].host! - duplicate content, reusing #{existing_by_hash.s3_key}"
        end
        source.update!(pdf_hosted_file: existing_by_hash)
        return existing_by_hash
      end

      # Check for existing by URL (same URL already hosted)
      existing_by_url = PdfHostedFile.find_by(source_url: source.source_url)
      if existing_by_url
        indent do
          log "[PdfHostingService:ContentSource:#{source.id}].host! - URL already hosted, reusing #{existing_by_url.s3_key}"
        end
        source.update!(pdf_hosted_file: existing_by_url)
        return existing_by_url
      end

      # Upload to S3
      s3_key = "pdfs/#{content_hash}.pdf"
      upload_to_s3(temp_file, s3_key)

      indent do
        log "[PdfHostingService:ContentSource:#{source.id}].host! - uploaded to s3://#{bucket}/#{s3_key}"
      end

      # Create tracking record
      hosted_file = PdfHostedFile.create!(
        content_hash: content_hash,
        source_url: source.source_url,
        s3_key: s3_key,
        file_size: temp_file.size,
        page_count: source.pdf_page_count
      )

      source.update!(pdf_hosted_file: hosted_file)

      log "[PdfHostingService:ContentSource:#{source.id}].host! - DONE"
      hosted_file
    ensure
      temp_file.close
      temp_file.unlink
    end
  rescue => e
    log "[PdfHostingService:ContentSource:#{source.id}].host! - ERROR: #{e.class}: #{e.message}"
    nil
  end

  # Check if PDF is already hosted
  def already_hosted?
    source.pdf_hosted_file.present?
  end

  # Get public URL for the hosted PDF
  def public_url
    source.pdf_hosted_file&.public_url
  end

  private

  def download_pdf
    indent do
      log "[PdfHostingService:ContentSource:#{source.id}].download - downloading..."
    end

    temp_file = Tempfile.new(["pdf", ".pdf"], binmode: true)

    conn = Faraday.new do |f|
      f.adapter Faraday.default_adapter
      f.options.timeout = 120
      f.options.open_timeout = 30
    end

    response = conn.get(source.source_url)

    if response.status == 200
      temp_file.write(response.body)
      temp_file.rewind
      indent do
        indent do
          log "[PdfHostingService:ContentSource:#{source.id}].download - complete, #{(temp_file.size / 1024.0 / 1024.0).round(2)}MB"
        end
      end
      temp_file
    else
      temp_file.close
      temp_file.unlink
      indent do
        log "[PdfHostingService:ContentSource:#{source.id}].download - failed: HTTP #{response.status}"
      end
      nil
    end
  rescue => e
    indent do
      log "[PdfHostingService:ContentSource:#{source.id}].download - ERROR: #{e.message}"
    end
    nil
  end

  def upload_to_s3(file, s3_key)
    s3_client.put_object(
      bucket: bucket,
      key: s3_key,
      body: File.open(file.path, "rb"),
      content_type: "application/pdf",
      acl: "public-read"
    )
  end

  def s3_client
    @s3_client ||= Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-west-2",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )
  end

  def bucket
    Rails.application.credentials.dig(:aws, :bucket)
  end
end
