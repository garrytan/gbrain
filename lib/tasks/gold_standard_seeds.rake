namespace :seeds do
  desc "Full idempotent load: download → import → fix IDs → attach media → attach images → rebuild RAG"
  task full_load: :environment do
    puts "=" * 60
    puts "FULL SEED LOAD (idempotent)"
    puts "=" * 60
    puts ""

    # Step 1: Download seeds from S3
    puts "Step 1/6: Downloading seeds from S3..."
    Rake::Task["seeds:download"].invoke
    puts ""

    # Step 2: Import data (skips existing records)
    puts "Step 2/6: Importing seed data..."
    Rake::Task["seeds:import"].invoke
    puts ""

    # Step 3: Fix featured_media_id references
    puts "Step 3/6: Fixing media ID references..."
    Rake::Task["seeds:fix_media_ids"].invoke
    puts ""

    # Step 4: Re-attach ContentMedia files from S3
    puts "Step 4/6: Attaching ContentMedia files from S3..."
    Rake::Task["seeds:attach_media"].invoke
    puts ""

    # Step 5: Re-attach Post featured images
    puts "Step 5/6: Attaching Post featured images..."
    Rake::Task["seeds:attach_images"].invoke
    puts ""

    # Step 6: Rebuild RAG embeddings
    puts "Step 6/6: Rebuilding RAG embeddings..."
    Rake::Task["rag:sync"].invoke
    puts ""

    puts "=" * 60
    puts "FULL SEED LOAD COMPLETE!"
    puts "=" * 60
  end

  desc "Export gold standard sync data to db/seeds/"
  task export: :environment do
    require "json"

    seeds_dir = Rails.root.join("db/seeds")
    FileUtils.mkdir_p(seeds_dir)

    puts "Exporting Gold Standard Sync Data"
    puts "=" * 50
    puts ""

    # Export XAccounts (required by TweetLinks)
    x_accounts = XAccount.all.order(:created_at)
    File.write(seeds_dir.join("x_accounts.json"), JSON.pretty_generate(
      x_accounts.map { |a| a.attributes.except("id", "organization_id") }
    ))
    puts "XAccounts: #{x_accounts.count} → x_accounts.json"

    # Export XPosts
    xposts = XPost.all.order(:tweeted_at)
    File.write(seeds_dir.join("x_posts.json"), JSON.pretty_generate(
      xposts.map do |x|
        attrs = x.attributes.except("id")
        attrs["_x_account_username"] = x.x_account&.username
        attrs
      end
    ))
    puts "XPosts: #{xposts.count} → x_posts.json"

    # Export ContentSources (with parent relationship)
    sources = ContentSource.all.order(:created_at)
    File.write(seeds_dir.join("content_sources.json"), JSON.pretty_generate(
      sources.map do |s|
        attrs = s.attributes.except("id", "organization_id", "publication_id")
        # Store parent URL for thread/quote relationships
        attrs["_parent_source_url"] = s.parent_content_source&.source_url
        attrs
      end
    ))
    puts "ContentSources: #{sources.count} → content_sources.json"

    # Export ContentMedia
    media = ContentMedia.unscoped.order(:created_at)
    File.write(seeds_dir.join("content_media.json"), JSON.pretty_generate(
      media.map do |m|
        attrs = m.attributes.except("id")
        # Store source_url instead of content_source_id for linking
        attrs["_content_source_url"] = m.content_source&.source_url
        attrs["_duplicate_of_source_id"] = m.duplicate_of&.source_id
        attrs["_thumbnail_source_id"] = m.thumbnail&.source_id
        attrs
      end
    ))
    puts "ContentMedia: #{media.count} → content_media.json"

    # Export Channels (required for classifications)
    channels = Channel.all.order(:position)
    File.write(seeds_dir.join("channels.json"), JSON.pretty_generate(
      channels.map { |c| c.attributes.except("id") }
    ))
    puts "Channels: #{channels.count} → channels.json"

    # NOTE: ContentChunks (embeddings) are NOT exported.
    # Regenerate after import with:
    #   bin/rails runner "ContentSource.find_each { |s| ContentIngestionService.new(s).ingest if s.content_chunks.empty? }"
    puts "ContentChunks: SKIPPED (regenerate embeddings after import)"

    # Export ContentBundles
    bundles = ContentBundle.all.order(:created_at)
    File.write(seeds_dir.join("content_bundles.json"), JSON.pretty_generate(
      bundles.map do |b|
        attrs = b.attributes.except("id")
        attrs["_root_source_url"] = b.root_content_source&.source_url
        attrs
      end
    ))
    puts "ContentBundles: #{bundles.count} → content_bundles.json"

    # Export ContentBundleItems
    items = ContentBundleItem.all.order(:created_at)
    File.write(seeds_dir.join("content_bundle_items.json"), JSON.pretty_generate(
      items.map do |i|
        attrs = i.attributes.except("id")
        attrs["_bundle_root_url"] = i.content_bundle&.root_content_source&.source_url
        attrs["_source_url"] = i.content_source&.source_url
        attrs
      end
    ))
    puts "ContentBundleItems: #{items.count} → content_bundle_items.json"

    # Export TweetLinks (tweet → article relationships)
    links = TweetLink.all.order(:created_at)
    File.write(seeds_dir.join("tweet_links.json"), JSON.pretty_generate(
      links.map do |l|
        attrs = l.attributes.except("id", "tweet_id", "linked_content_id", "x_account_id")
        attrs["_tweet_source_url"] = l.tweet&.source_url
        attrs["_linked_content_url"] = l.linked_content&.source_url
        attrs["_x_account_username"] = l.x_account&.username
        attrs
      end
    ))
    puts "TweetLinks: #{links.count} → tweet_links.json"

    # Export Posts (generated from bundles)
    posts = Post.includes(:featured_image_attachment).order(:created_at)
    File.write(seeds_dir.join("posts.json"), JSON.pretty_generate(
      posts.map do |p|
        attrs = p.attributes.except("id")
        attrs["_bundle_root_url"] = p.content_bundle&.root_content_source&.source_url
        attrs["_author_email"] = p.author&.email_address
        # Store featured_media source_id for re-attachment after import
        featured_media_id = p.structured_content&.dig("featured_media_id")
        if featured_media_id
          featured_media = ContentMedia.unscoped.find_by(id: featured_media_id)
          attrs["_featured_media_source_id"] = featured_media&.source_id
        end
        attrs
      end
    ))
    puts "Posts: #{posts.count} → posts.json"

    # Export PostClassifications
    post_classifications = PostClassification.all
    File.write(seeds_dir.join("post_classifications.json"), JSON.pretty_generate(
      post_classifications.map do |pc|
        attrs = pc.attributes.except("id")
        attrs["_post_title"] = pc.post&.title
        attrs["_post_bundle_root_url"] = pc.post&.content_bundle&.root_content_source&.source_url
        attrs["_channel_name"] = pc.channel&.name
        attrs
      end
    ))
    puts "PostClassifications: #{post_classifications.count} → post_classifications.json"

    puts ""
    puts "Export complete!"
    puts "Files in: #{seeds_dir}"
    puts ""
    puts "Note: Embeddings (ContentChunks) are NOT exported."
    puts "After import, regenerate with:"
    puts "  bin/rails runner \"ContentSource.find_each { |s| ContentIngestionService.new(s).ingest if s.content_chunks.empty? }\""
  end

  desc "Import gold standard sync data from db/seeds/ (requires fresh database)"
  task import: :environment do
    require "json"

    seeds_dir = Rails.root.join("db/seeds")

    puts "Importing Gold Standard Sync Data"
    puts "=" * 50
    puts "NOTE: Run on fresh database after db:seed."
    puts "      db:drop db:create db:migrate db:seed THEN seeds:import"
    puts ""

    # Skip callbacks that enqueue jobs during import
    ContentBundle.skip_callbacks_for_import = true
    Post.skip_callbacks_for_import = true

    # Build XAccount map (may already exist from db:seed)
    x_account_map = XAccount.pluck(:username, :id).to_h
    existing_count = x_account_map.count
    if File.exist?(seeds_dir.join("x_accounts.json"))
      data = JSON.parse(File.read(seeds_dir.join("x_accounts.json")))
      created = 0
      data.each do |attrs|
        next if x_account_map[attrs["username"]]  # Skip if exists from db:seed
        account = XAccount.create!(attrs.except("organization_id"))
        x_account_map[attrs["username"]] = account.id
        created += 1
      end
      puts "XAccounts: #{existing_count} from db:seed, #{created} new"
    end

    # Import XPosts (skip existing)
    if File.exist?(seeds_dir.join("x_posts.json"))
      data = JSON.parse(File.read(seeds_dir.join("x_posts.json")))
      existing_tweet_ids = XPost.pluck(:tweet_id).to_set
      created = 0
      data.each do |attrs|
        next if existing_tweet_ids.include?(attrs["tweet_id"])
        username = attrs.delete("_x_account_username")
        XPost.create!(attrs.except("content_source_id", "content_bundle_id", "post_id", "x_account_id").merge(
          x_account_id: x_account_map[username]
        ))
        created += 1
      end
      puts "XPosts: #{created} new, #{data.count - created} skipped (already exist)"
    end

    # Import ContentSources (skip existing, first pass without parent links)
    source_map = ContentSource.pluck(:source_url, :id).to_h  # Start with existing
    parent_links = []  # [{url:, parent_url:}]
    if File.exist?(seeds_dir.join("content_sources.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_sources.json")))
      existing_count = source_map.count
      created = 0
      # Map legacy source_type values to current enum.
      # TODO: Verify these mappings are correct — the Jan 2026 export had "news" (71)
      # and "substack" (10) which don't exist in the current ContentSource enum.
      # Both are mapped to "article" based on the enum comment: "All external crawled
      # content (news, substack, etc.)" — but this needs confirmation from someone
      # who understands the original source data model.
      legacy_source_types = { "news" => "article", "substack" => "article" }

      data.each do |attrs|
        parent_url = attrs.delete("_parent_source_url")
        attrs["source_type"] = legacy_source_types.fetch(attrs["source_type"], attrs["source_type"])
        if source_map[attrs["source_url"]]
          # Already exists, still track parent for linking
          parent_links << { url: attrs["source_url"], parent_url: parent_url } if parent_url
          next
        end
        source = ContentSource.create!(attrs.except("organization_id", "publication_id", "parent_content_source_id"))
        source_map[attrs["source_url"]] = source.id
        parent_links << { url: attrs["source_url"], parent_url: parent_url } if parent_url
        created += 1
      end
      puts "ContentSources: #{created} new, #{existing_count} existing"

      # Second pass - link parents
      if parent_links.any?
        linked = 0
        parent_links.each do |link|
          source_id = source_map[link[:url]]
          parent_id = source_map[link[:parent_url]]
          if source_id && parent_id
            ContentSource.where(id: source_id, parent_content_source_id: nil).update_all(parent_content_source_id: parent_id)
            linked += 1
          end
        end
        puts "ContentSources: #{linked} parent relationships linked"
      end
    end

    # Import ContentMedia (skip existing)
    media_map = ContentMedia.unscoped.pluck(:source_id, :id).to_h  # Start with existing
    media_links = []
    if File.exist?(seeds_dir.join("content_media.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_media.json")))
      existing_count = media_map.count
      created = 0
      data.each do |attrs|
        source_url = attrs.delete("_content_source_url")
        dup_source_id = attrs.delete("_duplicate_of_source_id")
        thumb_source_id = attrs.delete("_thumbnail_source_id")
        content_source_id = source_map[source_url]
        next unless content_source_id

        if media_map[attrs["source_id"]]
          # Already exists, still track links
          media_links << { source_id: attrs["source_id"], duplicate_of_source_id: dup_source_id, thumbnail_source_id: thumb_source_id } if dup_source_id || thumb_source_id
          next
        end

        begin
          media = ContentMedia.create!(attrs.except("duplicate_of_id", "thumbnail_id").merge(
            content_source_id: content_source_id
          ))
          media_map[attrs["source_id"]] = media.id
          created += 1
        rescue ActiveRecord::RecordNotUnique
          # Already exists via unique constraint (content_source_id, original_url) — skip
          existing = ContentMedia.find_by(content_source_id: content_source_id, original_url: attrs["original_url"])
          media_map[attrs["source_id"]] = existing.id if existing
        end

        if dup_source_id || thumb_source_id
          media_links << { source_id: attrs["source_id"], duplicate_of_source_id: dup_source_id, thumbnail_source_id: thumb_source_id }
        end
      end
      puts "ContentMedia: #{created} new, #{existing_count} existing"

      # Second pass - link duplicates and thumbnails
      if media_links.any?
        media_links.each do |link|
          media_id = media_map[link[:source_id]]
          next unless media_id
          updates = {}
          updates[:duplicate_of_id] = media_map[link[:duplicate_of_source_id]] if link[:duplicate_of_source_id]
          updates[:thumbnail_id] = media_map[link[:thumbnail_source_id]] if link[:thumbnail_source_id]
          ContentMedia.unscoped.where(id: media_id).update_all(updates) if updates.any?
        end
        puts "ContentMedia: #{media_links.count} duplicate/thumbnail relationships linked"
      end
    end

    # Build Channel map (may already exist from db:seed)
    channel_map = Channel.pluck(:name, :id).to_h
    existing_count = channel_map.count
    if File.exist?(seeds_dir.join("channels.json"))
      data = JSON.parse(File.read(seeds_dir.join("channels.json")))
      created = 0
      data.each do |attrs|
        next if channel_map[attrs["name"]]  # Skip if exists from db:seed
        channel = Channel.create!(attrs)
        channel_map[attrs["name"]] = channel.id
        created += 1
      end
      puts "Channels: #{existing_count} from db:seed, #{created} new"
    end

    puts "ContentChunks: SKIPPED (regenerate after import)"

    # Import ContentBundles (skip existing)
    bundle_map = {}  # root_url -> id
    ContentBundle.includes(:root_content_source).find_each do |b|
      bundle_map[b.root_content_source&.source_url] = b.id if b.root_content_source
    end
    if File.exist?(seeds_dir.join("content_bundles.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_bundles.json")))
      existing_count = bundle_map.count
      created = 0
      data.each do |attrs|
        root_url = attrs.delete("_root_source_url")
        root_id = source_map[root_url]
        next unless root_id
        next if bundle_map[root_url]  # Skip existing

        bundle = ContentBundle.create!(attrs.except("root_content_source_id").merge(root_content_source_id: root_id))
        bundle_map[root_url] = bundle.id
        created += 1
      end
      puts "ContentBundles: #{created} new, #{existing_count} existing"
    end

    # Import ContentBundleItems (skip existing)
    existing_items = ContentBundleItem.pluck(:content_bundle_id, :content_source_id).to_set
    if File.exist?(seeds_dir.join("content_bundle_items.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_bundle_items.json")))
      existing_count = existing_items.count
      created = 0
      data.each do |attrs|
        bundle_root_url = attrs.delete("_bundle_root_url")
        source_url = attrs.delete("_source_url")
        bundle_id = bundle_map[bundle_root_url]
        source_id = source_map[source_url]
        next unless bundle_id && source_id
        next if existing_items.include?([bundle_id, source_id])

        ContentBundleItem.create!(attrs.except("content_bundle_id", "content_source_id").merge(
          content_bundle_id: bundle_id,
          content_source_id: source_id
        ))
        created += 1
      end
      puts "ContentBundleItems: #{created} new, #{existing_count} existing"
    end

    # Import TweetLinks (skip existing)
    existing_links = TweetLink.pluck(:tweet_id, :linked_content_id).to_set
    if File.exist?(seeds_dir.join("tweet_links.json"))
      data = JSON.parse(File.read(seeds_dir.join("tweet_links.json")))
      existing_count = existing_links.count
      created = 0
      data.each do |attrs|
        tweet_url = attrs.delete("_tweet_source_url")
        linked_url = attrs.delete("_linked_content_url")
        username = attrs.delete("_x_account_username")

        tweet_id = source_map[tweet_url]
        linked_id = source_map[linked_url]
        account_id = x_account_map[username]
        next unless tweet_id && linked_id && account_id
        next if existing_links.include?([tweet_id, linked_id])

        TweetLink.create!(attrs.merge(tweet_id: tweet_id, linked_content_id: linked_id, x_account_id: account_id))
        created += 1
      end
      puts "TweetLinks: #{created} new, #{existing_count} existing"
    end

    # Import Posts (skip existing)
    post_map = {}  # [title, bundle_id] -> id
    Post.find_each { |p| post_map[[p.title, p.content_bundle_id]] = p.id }
    if File.exist?(seeds_dir.join("posts.json"))
      data = JSON.parse(File.read(seeds_dir.join("posts.json")))
      existing_count = post_map.count
      created = 0
      data.each do |attrs|
        bundle_root_url = attrs.delete("_bundle_root_url")
        author_email = attrs.delete("_author_email")
        featured_media_source_id = attrs.delete("_featured_media_source_id")
        bundle_id = bundle_map[bundle_root_url]
        next if post_map[[attrs["title"], bundle_id]]  # Skip existing

        # Update featured_media_id to new ContentMedia ID (for lookup during image attachment)
        structured = attrs["structured_content"] || {}
        if featured_media_source_id && media_map[featured_media_source_id]
          structured["featured_media_id"] = media_map[featured_media_source_id]
          attrs["structured_content"] = structured
        end

        # Publish posts that have published_at set (export may have saved them as draft)
        if attrs["published_at"].present? && attrs["status"] == "draft"
          attrs["status"] = "published"
        end

        author = User.find_by!(email_address: author_email)  # Must exist from db:seed
        begin
          post = Post.create!(attrs.except("content_bundle_id", "author_id", "approved_by_id").merge(
            content_bundle_id: bundle_id,
            author: author
          ))
          post_map[[attrs["title"], bundle_id]] = post.id
          created += 1
        rescue ActiveRecord::RecordNotUnique
          # Duplicate content_bundle_id — skip
          existing = Post.find_by(content_bundle_id: bundle_id)
          post_map[[attrs["title"], bundle_id]] = existing.id if existing
        end
      end
      puts "Posts: #{created} new, #{existing_count} existing"

      # Link featured_content_media_id from structured_content.featured_media_id
      linked = 0
      Post.where(featured_content_media_id: nil).find_each do |post|
        media_id = post.structured_content&.dig("featured_media_id")
        next unless media_id.present?
        media = ContentMedia.find_by(id: media_id)
        if media
          post.update_column(:featured_content_media_id, media.id)
          linked += 1
        end
      end
      puts "Posts: #{linked} featured images linked" if linked > 0
    end

    # Import PostClassifications (skip existing)
    existing_pc = PostClassification.pluck(:post_id, :channel_id).to_set
    if File.exist?(seeds_dir.join("post_classifications.json"))
      data = JSON.parse(File.read(seeds_dir.join("post_classifications.json")))
      existing_count = existing_pc.count
      created = 0
      data.each do |attrs|
        post_title = attrs.delete("_post_title")
        post_bundle_root_url = attrs.delete("_post_bundle_root_url")
        channel_name = attrs.delete("_channel_name")

        bundle_id = bundle_map[post_bundle_root_url]
        post_id = post_map[[post_title, bundle_id]]
        channel_id = channel_map[channel_name]
        next unless post_id && channel_id
        next if existing_pc.include?([post_id, channel_id])

        begin
          PostClassification.create!(attrs.except("post_id", "channel_id").merge(
            post_id: post_id,
            channel_id: channel_id
          ))
          created += 1
        rescue ActiveRecord::RecordNotUnique
          # Duplicate post/channel pair — skip
        end
      end
      puts "PostClassifications: #{created} new, #{existing_count} existing"
    end

    # Link XPosts to ContentSources and Bundles
    XPost.where.not(tweet_id: nil).find_each do |xpost|
      source = ContentSource.find_by(source_url: "https://x.com/#{xpost.author_username}/status/#{xpost.tweet_id}")
      if source
        bundle = ContentBundle.find_by(root_content_source_id: source.id)
        xpost.update_columns(
          content_source_id: source.id,
          content_bundle_id: bundle&.id
        )
      end
    end
    puts "XPosts linked to sources/bundles"

    # Reset callback flags
    ContentBundle.skip_callbacks_for_import = false
    Post.skip_callbacks_for_import = false

    puts ""
    puts "Import complete!"
    puts ""
    puts "NEXT STEP: bin/rails rag:sync"
  end

  desc "Show seed file sizes"
  task stats: :environment do
    seeds_dir = Rails.root.join("db/seeds")

    puts "Seed File Statistics"
    puts "=" * 50

    total = 0
    Dir.glob(seeds_dir.join("*.json")).sort.each do |f|
      size = File.size(f)
      total += size
      name = File.basename(f)
      puts "  #{name.ljust(30)} #{(size / 1024.0).round(1)} KB"
    end

    puts "-" * 50
    puts "  #{'TOTAL'.ljust(30)} #{(total / 1024.0 / 1024.0).round(2)} MB"
  end

  desc "Upload seeds to S3"
  task upload: :environment do
    require "aws-sdk-s3"

    seeds_dir = Rails.root.join("db/seeds")
    timestamp = Time.current.strftime("%Y-%m-%d")
    archive_name = "seeds-#{timestamp}.tar.gz"
    archive_path = Rails.root.join("tmp", archive_name)

    # Create tar.gz of all JSON files
    puts "Creating archive: #{archive_name}"
    system("tar", "-czf", archive_path.to_s, "-C", seeds_dir.to_s, *Dir.glob(seeds_dir.join("*.json")).map { |f| File.basename(f) })

    # Get S3 client from Active Storage config
    s3_config = Rails.application.config.active_storage.service_configurations["amazon"]
    unless s3_config
      puts "ERROR: No 'amazon' service configured in storage.yml"
      exit 1
    end

    s3 = Aws::S3::Client.new(
      region: s3_config["region"],
      access_key_id: s3_config["access_key_id"],
      secret_access_key: s3_config["secret_access_key"]
    )
    bucket = s3_config["bucket"]

    # Upload dated version
    puts "Uploading to s3://#{bucket}/seeds/#{archive_name}"
    File.open(archive_path, "rb") do |file|
      s3.put_object(bucket: bucket, key: "seeds/#{archive_name}", body: file)
    end

    # Upload as latest
    puts "Uploading to s3://#{bucket}/seeds/latest.tar.gz"
    File.open(archive_path, "rb") do |file|
      s3.put_object(bucket: bucket, key: "seeds/latest.tar.gz", body: file)
    end

    # Cleanup
    File.delete(archive_path)

    puts ""
    puts "Upload complete!"
    puts "  Dated:  s3://#{bucket}/seeds/#{archive_name}"
    puts "  Latest: s3://#{bucket}/seeds/latest.tar.gz"
  end

  desc "Download seeds from S3"
  task :download, [:version] => :environment do |t, args|
    require "aws-sdk-s3"

    version = args[:version] || "latest"
    archive_name = version == "latest" ? "latest.tar.gz" : "seeds-#{version}.tar.gz"
    seeds_dir = Rails.root.join("db/seeds")
    archive_path = Rails.root.join("tmp", archive_name)

    # Get S3 client from Active Storage config
    s3_config = Rails.application.config.active_storage.service_configurations["amazon"]
    unless s3_config
      puts "ERROR: No 'amazon' service configured in storage.yml"
      exit 1
    end

    s3 = Aws::S3::Client.new(
      region: s3_config["region"],
      access_key_id: s3_config["access_key_id"],
      secret_access_key: s3_config["secret_access_key"]
    )
    bucket = s3_config["bucket"]

    # Download
    puts "Downloading s3://#{bucket}/seeds/#{archive_name}"
    begin
      File.open(archive_path, "wb") do |file|
        s3.get_object(bucket: bucket, key: "seeds/#{archive_name}") do |chunk|
          file.write(chunk)
        end
      end
    rescue Aws::S3::Errors::NoSuchKey
      puts "ERROR: seeds/#{archive_name} not found in S3"
      exit 1
    end

    # Extract
    puts "Extracting to #{seeds_dir}"
    FileUtils.mkdir_p(seeds_dir)
    system("tar", "-xzf", archive_path.to_s, "-C", seeds_dir.to_s)

    # Cleanup
    File.delete(archive_path)

    puts ""
    puts "Download complete!"
    puts "Run 'bin/rails seeds:import' to import the data."
  end

  desc "List available seeds in S3"
  task list_remote: :environment do
    require "aws-sdk-s3"

    s3_config = Rails.application.config.active_storage.service_configurations["amazon"]
    unless s3_config
      puts "ERROR: No 'amazon' service configured in storage.yml"
      exit 1
    end

    s3 = Aws::S3::Client.new(
      region: s3_config["region"],
      access_key_id: s3_config["access_key_id"],
      secret_access_key: s3_config["secret_access_key"]
    )
    bucket = s3_config["bucket"]

    puts "Available seeds in s3://#{bucket}/seeds/"
    puts "=" * 50

    resp = s3.list_objects_v2(bucket: bucket, prefix: "seeds/")
    resp.contents.sort_by(&:last_modified).reverse.each do |obj|
      size_mb = (obj.size / 1024.0 / 1024.0).round(2)
      puts "  #{obj.key.sub('seeds/', '').ljust(25)} #{size_mb.to_s.rjust(6)} MB  #{obj.last_modified.strftime('%Y-%m-%d %H:%M')}"
    end
  end

  desc "Fix up featured_media_id references from seeds export (run if import was done before export had _featured_media_source_id)"
  task fix_media_ids: :environment do
    require "json"

    seeds_dir = Rails.root.join("db/seeds")
    posts_file = seeds_dir.join("posts.json")

    unless File.exist?(posts_file)
      puts "ERROR: #{posts_file} not found. Run seeds:download first."
      exit 1
    end

    puts "Fixing featured_media_id references"
    puts "=" * 50

    # Build media_map: source_id -> current database id
    media_map = ContentMedia.unscoped.pluck(:source_id, :id).to_h
    puts "ContentMedia map built: #{media_map.count} entries"

    # Load posts from export
    data = JSON.parse(File.read(posts_file))

    fixed = 0
    skipped = 0

    data.each do |attrs|
      featured_media_source_id = attrs["_featured_media_source_id"]
      next unless featured_media_source_id

      # Find the post by title + bundle
      bundle_root_url = attrs["_bundle_root_url"]
      source = ContentSource.find_by(source_url: bundle_root_url)
      bundle = source && ContentBundle.find_by(root_content_source_id: source.id)
      post = Post.find_by(title: attrs["title"], content_bundle_id: bundle&.id)

      unless post
        puts "  SKIP: Post not found - #{attrs['title']&.truncate(50)}"
        skipped += 1
        next
      end

      new_media_id = media_map[featured_media_source_id]
      unless new_media_id
        puts "  SKIP: ContentMedia not found for source_id #{featured_media_source_id}"
        skipped += 1
        next
      end

      current_id = post.structured_content&.dig("featured_media_id")
      if current_id == new_media_id
        skipped += 1
        next
      end

      # Update structured_content with correct media ID
      structured = post.structured_content || {}
      structured["featured_media_id"] = new_media_id
      post.update_column(:structured_content, structured)
      puts "  OK: Post ##{post.id} - #{new_media_id} (was #{current_id})"
      fixed += 1
    end

    puts ""
    puts "Done! Fixed: #{fixed}, Skipped: #{skipped}"
  end

  desc "Re-attach ContentMedia files from S3 (run after seeds:import)"
  task attach_media: :environment do
    require "aws-sdk-s3"

    puts "Re-attaching ContentMedia files from S3"
    puts "=" * 50

    # Find ContentMedia with s3_key but no Active Storage attachment
    media_without_files = ContentMedia.unscoped
                                      .left_joins(:file_attachment)
                                      .where(active_storage_attachments: { id: nil })
                                      .where.not(s3_key: nil)

    total = media_without_files.count
    puts "Found #{total} ContentMedia records needing file re-attachment"
    puts ""

    if total == 0
      puts "Nothing to do!"
      next
    end

    # Get S3 client to check file existence and get metadata
    s3_config = Rails.application.config.active_storage.service_configurations["amazon"]
    unless s3_config
      puts "ERROR: No 'amazon' service configured in storage.yml"
      exit 1
    end

    s3 = Aws::S3::Client.new(
      region: s3_config["region"],
      access_key_id: s3_config["access_key_id"],
      secret_access_key: s3_config["secret_access_key"]
    )
    bucket = s3_config["bucket"]

    attached = 0
    failed = 0

    media_without_files.find_each.with_index do |media, index|
      pct = ((index + 1).to_f / total * 100).round(1)
      print "\r[#{index + 1}/#{total}] (#{pct}%) Attaching... "

      begin
        # Get file metadata from S3 (HEAD request - no download)
        head = s3.head_object(bucket: bucket, key: media.s3_key)

        # Convert S3 ETag (hex MD5) to ActiveStorage checksum (base64 MD5)
        # S3 multipart ETags have dashes and aren't valid MD5, so skip those
        etag_hex = head.etag&.tr('"', '')
        checksum = if etag_hex && !etag_hex.include?('-')
          # Convert hex to base64: hex -> binary -> base64
          [[etag_hex].pack('H*')].pack('m0')
        else
          # Multipart upload - need to download and compute checksum
          obj = s3.get_object(bucket: bucket, key: media.s3_key)
          Digest::MD5.base64digest(obj.body.read)
        end

        # Create Active Storage blob pointing to existing S3 file
        blob = ActiveStorage::Blob.create!(
          key: media.s3_key,
          filename: File.basename(media.s3_key),
          content_type: head.content_type || "image/jpeg",
          byte_size: head.content_length,
          checksum: checksum,
          service_name: "amazon"
        )

        # Attach blob to ContentMedia
        media.file.attach(blob)
        attached += 1
      rescue Aws::S3::Errors::NotFound
        puts "\n  SKIP: #{media.s3_key} not found in S3"
        failed += 1
      rescue => e
        puts "\n  FAIL: #{media.s3_key} - #{e.message}"
        failed += 1
      end
    end

    puts "\n\nDone! Attached: #{attached}, Failed: #{failed}"
  end

  desc "Fix ActiveStorage checksums (converts hex ETags to base64 MD5)"
  task fix_checksums: :environment do
    require "aws-sdk-s3"

    puts "Fixing ActiveStorage blob checksums"
    puts "=" * 50

    s3_config = Rails.application.config.active_storage.service_configurations["amazon"]
    unless s3_config
      puts "ERROR: No 'amazon' service configured in storage.yml"
      exit 1
    end

    s3 = Aws::S3::Client.new(
      region: s3_config["region"],
      access_key_id: s3_config["access_key_id"],
      secret_access_key: s3_config["secret_access_key"]
    )
    bucket = s3_config["bucket"]

    # Find blobs with hex checksums (32 hex chars) instead of base64 (24 chars ending in =)
    # Hex MD5 is 32 chars, Base64 MD5 is 24 chars
    # Also verify it looks like hex (only 0-9a-f characters)
    blobs = ActiveStorage::Blob.where(service_name: "amazon")
                               .where("length(checksum) = 32")
                               .where("checksum ~ '^[0-9a-f]+$'")

    total = blobs.count
    puts "Found #{total} blobs with potentially incorrect checksums"

    if total == 0
      puts "Nothing to fix!"
      next
    end

    fixed = 0
    failed = 0

    blobs.find_each.with_index do |blob, index|
      puts "[#{index + 1}/#{total}] Fixing #{blob.key}..."

      begin
        # Get ETag from S3
        head = s3.head_object(bucket: bucket, key: blob.key)
        etag_hex = head.etag&.tr('"', '')

        if etag_hex && !etag_hex.include?('-')
          # Convert hex to base64
          new_checksum = [[etag_hex].pack('H*')].pack('m0')
          blob.update_column(:checksum, new_checksum)
          fixed += 1
        else
          # Multipart - download and compute
          obj = s3.get_object(bucket: bucket, key: blob.key)
          new_checksum = Digest::MD5.base64digest(obj.body.read)
          blob.update_column(:checksum, new_checksum)
          fixed += 1
        end
      rescue Aws::S3::Errors::NotFound
        puts "  SKIP: #{blob.key} not found in S3"
        failed += 1
      rescue => e
        puts "  FAIL: #{blob.key} - #{e.message}"
        failed += 1
      end
    end

    puts "\nDone! Fixed: #{fixed}, Failed: #{failed}"
  end

  desc "Re-attach featured images to Posts from ContentMedia (run after seeds:attach_media)"
  task attach_images: :environment do
    require "open-uri"

    puts "Attaching featured images to Posts"
    puts "=" * 50

    # Find posts without featured images but with featured_media_id in structured_content
    posts = Post.left_joins(:featured_image_attachment)
                .where(active_storage_attachments: { id: nil })
                .where.not(structured_content: nil)

    attached = 0
    skipped = 0
    failed = 0

    posts.find_each do |post|
      media_id = post.structured_content&.dig("featured_media_id")
      unless media_id
        skipped += 1
        next
      end

      media = ContentMedia.unscoped.find_by(id: media_id)
      unless media
        puts "  SKIP: Post ##{post.id} - ContentMedia ##{media_id} not found"
        skipped += 1
        next
      end

      begin
        # Try S3 file first, fall back to original_url
        if media.file&.attached?
          post.featured_image.attach(
            io: StringIO.new(media.file.download),
            filename: media.file.filename.to_s,
            content_type: media.file.content_type
          )
        elsif media.original_url.present?
          # Socket-level timeouts so a wedged CDN connection can't hang the
          # seed task. See CLAUDE.md "HTTP client timeouts" rule.
          image_data = URI.open(media.original_url, open_timeout: 5, read_timeout: 60).read
          filename = File.basename(URI.parse(media.original_url).path).presence || "image.jpg"
          post.featured_image.attach(
            io: StringIO.new(image_data),
            filename: filename,
            content_type: "image/jpeg"
          )
        else
          puts "  SKIP: Post ##{post.id} - ContentMedia ##{media_id} has no file or URL"
          skipped += 1
          next
        end
        puts "  OK: Post ##{post.id} \"#{post.title.truncate(50)}\" <- ContentMedia ##{media_id}"
        attached += 1
      rescue => e
        puts "  FAIL: Post ##{post.id} - #{e.message}"
        failed += 1
      end
    end

    puts ""
    puts "Done! Attached: #{attached}, Skipped: #{skipped}, Failed: #{failed}"
  end
end
