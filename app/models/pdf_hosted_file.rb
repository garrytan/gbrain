# Tracks PDFs hosted in S3 for permanence and deduplication
#
# Deduplication strategy:
#   - content_hash: SHA256 of PDF content (catches same PDF from different URLs)
#   - source_url: Original URL (avoids re-downloading same URL)
#
class PdfHostedFile < ApplicationRecord
  has_many :content_sources

  validates :content_hash, presence: true, uniqueness: true
  validates :source_url, presence: true
  validates :s3_key, presence: true, uniqueness: true

  # Get public URL for the hosted PDF
  def public_url
    cdn_url || s3_url
  end

  def s3_url
    return nil unless s3_key.present?
    "https://#{bucket}.s3.amazonaws.com/#{s3_key}"
  end

  def cdn_url
    return nil unless s3_key.present?
    cloudfront_domain = Rails.application.credentials.dig(:aws, :cloudfront_domain)
    return nil unless cloudfront_domain.present?
    "https://#{cloudfront_domain}/#{s3_key}"
  end

  # Check if a PDF with this content hash already exists
  def self.find_by_hash(content_hash)
    find_by(content_hash: content_hash)
  end

  # Check if a PDF from this URL already exists
  def self.find_by_source_url(url)
    find_by(source_url: url)
  end

  private

  def bucket
    Rails.application.credentials.dig(:aws, :bucket)
  end
end
