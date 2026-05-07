# Sync candidate headshots from public/people-photos/<slug>.<ext> to S3 and
# rewrite Person.photo_url to the CloudFront URL. Idempotent — re-run any time;
# only writes to DB when photo_url actually changes. Run inside the deployed
# container so AWS credentials come from the env's encrypted creds:
#
#   fly ssh console -a garryslist-staging -C 'bin/rails people_photos:upload_to_s3'
#   fly ssh console -a garryslist          -C 'bin/rails people_photos:upload_to_s3'

namespace :people_photos do
  desc "Upload public/people-photos/* to S3 and rewrite Person.photo_url to CloudFront URLs"
  task upload_to_s3: :environment do
    source_dir = Rails.root.join("public", "people-photos")
    abort "Source dir does not exist: #{source_dir}" unless source_dir.directory?

    bucket          = Rails.application.credentials.dig(:aws, :bucket)
    region          = Rails.application.credentials.dig(:aws, :region) || "us-west-2"
    cloudfront_host = Rails.application.credentials.dig(:aws, :cloudfront_host)
    abort "AWS bucket not configured"          if bucket.blank?
    abort "CloudFront host not configured"     if cloudfront_host.blank?

    s3 = Aws::S3::Client.new(
      region: region,
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )

    content_types = { ".jpg" => "image/jpeg", ".jpeg" => "image/jpeg",
                      ".png" => "image/png",  ".webp" => "image/webp" }
    counts = { uploaded: 0, updated: 0, skipped_no_person: 0, skipped_unknown_ext: 0 }

    source_dir.children.select(&:file?).sort.each do |path|
      slug = path.basename(path.extname).to_s
      content_type = content_types[path.extname.downcase]
      unless content_type
        counts[:skipped_unknown_ext] += 1
        warn "[people_photos] skip (unknown ext): #{path.basename}"
        next
      end

      person = Person.find_by(slug: slug)
      unless person
        counts[:skipped_no_person] += 1
        warn "[people_photos] skip (no Person with slug=#{slug}): #{path.basename}"
        next
      end

      key = "people-photos/#{path.basename}"
      File.open(path, "rb") do |f|
        # No `acl:` — the bucket has BucketOwnerEnforced (ACLs disabled).
        # Public access is granted via bucket policy + CloudFront origin access.
        s3.put_object(bucket: bucket, key: key, body: f, content_type: content_type,
                      cache_control: "public, max-age=31536000, immutable")
      end
      counts[:uploaded] += 1

      cdn_url = "https://#{cloudfront_host}/#{key}"
      if person.photo_url != cdn_url
        person.update_column(:photo_url, cdn_url)
        counts[:updated] += 1
      end
      puts "[people_photos] OK #{slug} -> #{cdn_url}"
    end

    puts "Done: #{counts.inspect}"
  end
end
