# frozen_string_literal: true

namespace :posts do
  desc "Migrate featured_image attachments to ContentMedia (for posts without featured_content_media)"
  task migrate_featured_images: :environment do
    include GracefulShutdown

    log_file = Rails.root.join("log", "migrate_featured_images.log")
    File.delete(log_file) if File.exist?(log_file)
    file = File.open(log_file, "a")
    file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"
      puts line
      file.puts line
    }

    log.call "Log file: #{log_file}"
    log.call "═" * 60
    log.call "▶ STARTING: Migrate featured_image attachments to ContentMedia"
    log.call "═" * 60

    begin
      # Find posts with featured_image but no featured_content_media
      orphan_ids = ActiveStorage::Attachment
        .where(record_type: "Post", name: "featured_image")
        .pluck(:record_id)

      posts = Post.where(id: orphan_ids, featured_content_media_id: nil)
      total = posts.count

      log.call "Found #{total} posts with featured_image but no featured_content_media"

      if total == 0
        log.call "Nothing to migrate!"
        log.call "═" * 60
        log.call "✓ COMPLETE: No migration needed"
        log.call "═" * 60
        next
      end

      migrated = 0
      skipped = 0
      errors = 0

      posts.find_each.with_index do |post, i|
        break if should_stop?

        begin
          # FIRST: Check if bundle already has displayable media we can use
          if post.content_bundle.present?
            bundle_media = post.content_bundle.content_sources.flat_map(&:content_media).find(&:displayable_as_image?)
            if bundle_media
              post.update!(featured_content_media: bundle_media)
              log.call "[#{i + 1}/#{total}] Post##{post.id}: Used existing bundle media ##{bundle_media.id} - \"#{post.title.truncate(40)}\""
              migrated += 1
              next
            end
          end

          # No bundle media - need to migrate from featured_image attachment
          attachment = ActiveStorage::Attachment.find_by(
            record_type: "Post",
            record_id: post.id,
            name: "featured_image"
          )

          unless attachment&.blob
            log.call "[#{i + 1}/#{total}] Post##{post.id}: Skipped - no bundle media and no featured_image attachment"
            skipped += 1
            next
          end

          blob = attachment.blob

          # Create a placeholder ContentSource for the media
          source = ContentSource.create!(
            source_type: :uploaded_image,
            source_url: "migrated://featured_image/post-#{post.id}",
            title: "Migrated featured image for: #{post.title.truncate(50)}",
            crawl_status: :crawl_complete,
            metadata: {
              "migrated_from" => "featured_image",
              "migrated_at" => Time.current.iso8601,
              "post_id" => post.id
            }
          )

          # Create ContentMedia record
          media = ContentMedia.create!(
            content_source: source,
            media_type: :photo,
            original_url: blob.filename.to_s,
            position: 0,
            processing_status: :complete,
            metadata: {
              "width" => blob.metadata["width"],
              "height" => blob.metadata["height"],
              "migrated_from" => "featured_image",
              "migrated_at" => Time.current.iso8601
            }
          )

          # Attach the same blob (no re-download needed)
          media.file.attach(blob)

          # Link to post
          post.update!(featured_content_media: media)

          log.call "[#{i + 1}/#{total}] Post##{post.id}: Created ContentMedia##{media.id} - \"#{post.title.truncate(40)}\""
          migrated += 1
        rescue => e
          log.call "[#{i + 1}/#{total}] Post##{post.id}: ERROR - #{e.class}: #{e.message}"
          log.call "  #{e.backtrace.first(2).join("\n  ")}"
          errors += 1
        end
      end

      log.call "─" * 60
      log.call "Summary:"
      log.call "  Migrated: #{migrated}"
      log.call "  Skipped:  #{skipped}"
      log.call "  Errors:   #{errors}"
      log.call "═" * 60
      log.call "✓ COMPLETE: Migration finished"
      log.call "═" * 60

      cleanup_kill_file if should_stop?
    rescue => e
      log.call "═" * 60
      log.call "✗ FATAL ERROR: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      log.call "═" * 60
      raise
    ensure
      file.close
    end
  end

  desc "Verify all posts with featured_image have featured_content_media"
  task verify_featured_images: :environment do
    # Posts with featured_image attachment
    posts_with_attachment = ActiveStorage::Attachment
      .where(record_type: "Post", name: "featured_image")
      .pluck(:record_id)

    # Posts with featured_image but no featured_content_media
    orphans = Post.where(id: posts_with_attachment, featured_content_media_id: nil)

    puts "Posts with featured_image attachment: #{posts_with_attachment.count}"
    puts "Posts with featured_content_media: #{Post.where.not(featured_content_media_id: nil).count}"
    puts "Orphan posts (have attachment, no ContentMedia): #{orphans.count}"

    if orphans.any?
      puts "\nOrphan post IDs: #{orphans.pluck(:id).join(', ')}"
      puts "\nRun `bin/rails posts:migrate_featured_images` to migrate these."
    else
      puts "\n✓ All posts with featured_image have featured_content_media!"
    end
  end

  private

  def kill_file_name
    ".kill.featured_image_migration"
  end
end
