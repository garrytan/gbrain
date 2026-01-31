# Detects PDF URLs from various patterns
#
# Patterns detected:
#   - Direct .pdf extension (example.com/file.pdf)
#   - .pdf with query params (example.com/file.pdf?download=true)
#   - /pdf/ path segment (example.com/pdf/document)
#   - Known PDF hosts (arxiv.org/pdf/, papers.ssrn.com)
#
class PdfUrlDetector
  PDF_PATTERNS = [
    # Direct .pdf extension
    /\.pdf$/i,
    # .pdf with query params
    /\.pdf\?/i,
    # /pdf/ path segment (common for PDF viewers)
    %r{/pdf/}i,
    # arXiv PDFs
    %r{arxiv\.org/pdf/}i,
    # SSRN papers
    %r{papers\.ssrn\.com}i,
    # SF Government PDFs
    %r{sfgov\.org.*\.pdf}i,
    # CA Government PDFs
    %r{ca\.gov.*\.pdf}i,
    # Congressional Budget Office
    %r{cbo\.gov.*\.pdf}i,
    # Federal Reserve
    %r{federalreserve\.gov.*\.pdf}i
  ].freeze

  # Known PDF hosts where most URLs are PDFs
  PDF_HOSTS = %w[
    arxiv.org
    papers.ssrn.com
  ].freeze

  # Check if URL is likely a PDF
  def self.pdf_url?(url)
    return false if url.blank?

    # Direct pattern match
    return true if PDF_PATTERNS.any? { |pattern| url.match?(pattern) }

    # Check known PDF hosts
    begin
      uri = URI.parse(url)
      return true if PDF_HOSTS.include?(uri.host)
    rescue URI::InvalidURIError
      # Invalid URL, not a PDF
    end

    false
  end

  # Extract filename from PDF URL
  def self.extract_filename(url)
    return nil if url.blank?

    begin
      uri = URI.parse(url)
      path = uri.path

      # Get filename from path
      filename = File.basename(path)

      # Remove query string if present
      filename = filename.split("?").first

      # Return nil if not a real filename
      return nil if filename.blank? || !filename.include?(".")

      filename
    rescue URI::InvalidURIError
      nil
    end
  end

  # Normalize PDF URL for deduplication
  def self.normalize_url(url)
    return nil if url.blank?

    begin
      uri = URI.parse(url)

      # Remove tracking params but keep essential ones
      essential_params = %w[id page]
      if uri.query
        params = CGI.parse(uri.query)
        filtered = params.select { |k, _| essential_params.include?(k.downcase) }
        uri.query = filtered.empty? ? nil : URI.encode_www_form(filtered)
      end

      # Remove fragment
      uri.fragment = nil

      # Ensure https
      uri.scheme = "https" if uri.scheme == "http"

      uri.to_s
    rescue URI::InvalidURIError
      url
    end
  end
end
