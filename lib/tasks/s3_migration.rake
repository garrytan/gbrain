namespace :s3 do
  desc "Sync files from old bucket (garryslist-public) to new bucket (garryslist-prod)"
  task sync: :environment do
    old_bucket = "garryslist-public"
    new_bucket = Rails.application.credentials.dig(:aws, :bucket) || "garryslist-prod"
    region = Rails.application.credentials.dig(:aws, :region) || "us-east-1"

    if old_bucket == new_bucket
      puts "ERROR: Old and new buckets are the same (#{old_bucket})"
      puts "Update credentials with new bucket name first."
      exit 1
    end

    puts "S3 Migration"
    puts "=" * 50
    puts "From: #{old_bucket}"
    puts "To:   #{new_bucket}"
    puts "Region: #{region}"
    puts ""
    puts "This will copy ALL files. Run with:"
    puts ""
    puts "  aws s3 sync s3://#{old_bucket} s3://#{new_bucket} --region #{region}"
    puts ""
    puts "Estimated time: ~1 min per 1000 files"
    puts ""
    puts "After sync completes:"
    puts "  1. Deploy the app (storage.yml now points to #{new_bucket})"
    puts "  2. Verify images load on the site"
    puts "  3. Keep old bucket for 30 days as backup"
    puts "  4. Delete old bucket after confirming everything works"
  end

  desc "Verify CloudFront is working"
  task verify: :environment do
    cloudfront_host = Rails.application.credentials.dig(:aws, :cloudfront_host)

    if cloudfront_host.blank?
      puts "ERROR: CloudFront host not configured in credentials"
      puts "Add to credentials: aws.cloudfront_host: your-distribution.cloudfront.net"
      exit 1
    end

    puts "CloudFront Configuration"
    puts "=" * 50
    puts "Host: #{cloudfront_host}"
    puts ""

    # Find a recent ContentMedia with a file
    media = ContentMedia.where.not(s3_key: nil).order(created_at: :desc).first

    if media
      puts "Testing with ContentMedia ##{media.id}:"
      puts "  S3 key: #{media.s3_key}"
      puts "  CDN URL: #{media.cdn_url}"
      puts ""
      puts "Test the URL above in your browser."
    else
      puts "No ContentMedia with S3 keys found."
    end

    # Test Post featured image
    post = Post.joins(:featured_image_attachment).order(created_at: :desc).first
    if post
      puts ""
      puts "Testing with Post '#{post.title.truncate(30)}':"
      puts "  CDN URL: #{post.featured_image_url(:card)}"
    end
  end

  desc "Show S3 storage statistics"
  task stats: :environment do
    puts "Storage Statistics"
    puts "=" * 50
    puts ""
    puts "Active Storage Blobs: #{ActiveStorage::Blob.count}"
    puts "  Total size: #{(ActiveStorage::Blob.sum(:byte_size) / 1.megabyte).round(1)} MB"
    puts ""
    puts "ContentMedia:"
    puts "  Total: #{ContentMedia.unscoped.count}"
    puts "  With S3 key: #{ContentMedia.unscoped.where.not(s3_key: nil).count}"
    puts "  Photos: #{ContentMedia.unscoped.where(media_type: 'photo').count}"
    puts "  Videos: #{ContentMedia.unscoped.where(media_type: 'video').count}"
    puts ""
    puts "Posts with featured images: #{Post.joins(:featured_image_attachment).count}"
    puts "Team members with photos: #{TeamMember.joins(:photo_attachment).count}"
    puts "Donation receipts: #{DonationReceipt.joins(:receipt_file_attachment).count}"
  end
end
