namespace :seeds do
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
    posts = Post.all.order(:created_at)
    File.write(seeds_dir.join("posts.json"), JSON.pretty_generate(
      posts.map do |p|
        attrs = p.attributes.except("id")
        attrs["_bundle_root_url"] = p.content_bundle&.root_content_source&.source_url
        attrs["_author_email"] = p.author&.email
        attrs
      end
    ))
    puts "Posts: #{posts.count} → posts.json"

    # Export PostClassifications
    post_classifications = PostClassification.all
    File.write(seeds_dir.join("post_classifications.json"), JSON.pretty_generate(
      post_classifications.map do |pc|
        attrs = pc.attributes.except("id")
        attrs["_post_slug"] = pc.post&.slug
        attrs["_channel_name"] = pc.channel&.name
        attrs
      end
    ))
    puts "PostClassifications: #{post_classifications.count} → post_classifications.json"

    # Export ContentClassifications
    classifications = ContentClassification.all
    File.write(seeds_dir.join("content_classifications.json"), JSON.pretty_generate(
      classifications.map do |c|
        attrs = c.attributes.except("id")
        attrs["_content_source_url"] = c.content_source&.source_url
        attrs["_channel_name"] = c.channel&.name
        attrs
      end
    ))
    puts "ContentClassifications: #{classifications.count} → content_classifications.json"

    puts ""
    puts "Export complete!"
    puts "Files in: #{seeds_dir}"
    puts ""
    puts "Note: Embeddings (ContentChunks) are NOT exported."
    puts "After import, regenerate with:"
    puts "  bin/rails runner \"ContentSource.find_each { |s| ContentIngestionService.new(s).ingest if s.content_chunks.empty? }\""
  end

  desc "Import gold standard sync data from db/seeds/"
  task import: :environment do
    require "json"

    seeds_dir = Rails.root.join("db/seeds")

    puts "Importing Gold Standard Sync Data"
    puts "=" * 50
    puts ""

    # Import XAccounts first (required by XPosts and TweetLinks)
    x_account_map = {}  # username -> id
    if File.exist?(seeds_dir.join("x_accounts.json"))
      data = JSON.parse(File.read(seeds_dir.join("x_accounts.json")))
      data.each do |attrs|
        account = XAccount.find_or_create_by!(username: attrs["username"]) do |a|
          a.assign_attributes(attrs.except("username", "organization_id"))
        end
        x_account_map[attrs["username"]] = account.id
      end
      puts "XAccounts: #{data.count} imported"
    end

    # Import XPosts
    if File.exist?(seeds_dir.join("x_posts.json"))
      data = JSON.parse(File.read(seeds_dir.join("x_posts.json")))
      data.each do |attrs|
        username = attrs.delete("_x_account_username")
        XPost.find_or_create_by!(tweet_id: attrs["tweet_id"]) do |x|
          x.assign_attributes(attrs.except("tweet_id", "content_source_id", "content_bundle_id", "post_id", "x_account_id"))
          x.x_account_id = x_account_map[username] if username
        end
      end
      puts "XPosts: #{data.count} imported"
    end

    # Import ContentSources (first pass - create all without parent links)
    source_map = {}  # url -> id
    parent_links = []  # [{url:, parent_url:}]
    if File.exist?(seeds_dir.join("content_sources.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_sources.json")))
      data.each do |attrs|
        parent_url = attrs.delete("_parent_source_url")
        source = ContentSource.find_or_create_by!(source_url: attrs["source_url"]) do |s|
          s.assign_attributes(attrs.except("source_url", "parent_content_source_id"))
        end
        source_map[attrs["source_url"]] = source.id
        parent_links << { url: attrs["source_url"], parent_url: parent_url } if parent_url
      end
      puts "ContentSources: #{data.count} imported"

      # Second pass - link parents
      if parent_links.any?
        parent_links.each do |link|
          source_id = source_map[link[:url]]
          parent_id = source_map[link[:parent_url]]
          if source_id && parent_id
            ContentSource.where(id: source_id).update_all(parent_content_source_id: parent_id)
          end
        end
        puts "ContentSources: #{parent_links.count} parent relationships linked"
      end
    end

    # Import ContentMedia (first pass - create all)
    media_map = {}  # source_id -> id
    media_links = []  # [{source_id:, duplicate_of_source_id:, thumbnail_source_id:}]
    if File.exist?(seeds_dir.join("content_media.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_media.json")))
      data.each do |attrs|
        source_url = attrs.delete("_content_source_url")
        dup_source_id = attrs.delete("_duplicate_of_source_id")
        thumb_source_id = attrs.delete("_thumbnail_source_id")
        content_source_id = source_map[source_url]
        next unless content_source_id

        media = ContentMedia.unscoped.find_or_create_by!(
          content_source_id: content_source_id,
          source_id: attrs["source_id"]
        ) do |m|
          m.assign_attributes(attrs.except("source_id", "content_source_id", "duplicate_of_id", "thumbnail_id"))
        end
        media_map[attrs["source_id"]] = media.id

        # Store links for second pass
        if dup_source_id || thumb_source_id
          media_links << {
            source_id: attrs["source_id"],
            duplicate_of_source_id: dup_source_id,
            thumbnail_source_id: thumb_source_id
          }
        end
      end
      puts "ContentMedia: #{data.count} imported"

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

    # Import Channels (required for classifications)
    channel_map = {}  # name -> id
    if File.exist?(seeds_dir.join("channels.json"))
      data = JSON.parse(File.read(seeds_dir.join("channels.json")))
      data.each do |attrs|
        channel = Channel.find_or_create_by!(name: attrs["name"]) do |c|
          c.assign_attributes(attrs.except("name"))
        end
        channel_map[attrs["name"]] = channel.id
      end
      puts "Channels: #{data.count} imported"
    end

    # NOTE: ContentChunks are NOT imported - regenerate after import
    puts "ContentChunks: SKIPPED (regenerate after import)"

    # Import ContentBundles
    bundle_map = {}  # root_url -> id
    if File.exist?(seeds_dir.join("content_bundles.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_bundles.json")))
      data.each do |attrs|
        root_url = attrs.delete("_root_source_url")
        root_id = source_map[root_url]
        next unless root_id

        bundle = ContentBundle.find_or_create_by!(root_content_source_id: root_id) do |b|
          b.assign_attributes(attrs.except("root_content_source_id"))
        end
        bundle_map[root_url] = bundle.id
      end
      puts "ContentBundles: #{data.count} imported"
    end

    # Import ContentBundleItems
    if File.exist?(seeds_dir.join("content_bundle_items.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_bundle_items.json")))
      data.each do |attrs|
        bundle_root_url = attrs.delete("_bundle_root_url")
        source_url = attrs.delete("_source_url")
        bundle_id = bundle_map[bundle_root_url]
        source_id = source_map[source_url]
        next unless bundle_id && source_id

        ContentBundleItem.find_or_create_by!(
          content_bundle_id: bundle_id,
          content_source_id: source_id
        ) do |i|
          i.assign_attributes(attrs.except("content_bundle_id", "content_source_id"))
        end
      end
      puts "ContentBundleItems: #{data.count} imported"
    end

    # Import TweetLinks (tweet → article relationships)
    if File.exist?(seeds_dir.join("tweet_links.json"))
      data = JSON.parse(File.read(seeds_dir.join("tweet_links.json")))
      data.each do |attrs|
        tweet_url = attrs.delete("_tweet_source_url")
        linked_url = attrs.delete("_linked_content_url")
        username = attrs.delete("_x_account_username")

        tweet_id = source_map[tweet_url]
        linked_id = source_map[linked_url]
        account_id = x_account_map[username]
        next unless tweet_id && linked_id && account_id

        TweetLink.find_or_create_by!(
          linked_content_id: linked_id,
          x_account_id: account_id
        ) do |l|
          l.assign_attributes(attrs)
          l.tweet_id = tweet_id
        end
      end
      puts "TweetLinks: #{data.count} imported"
    end

    # Import Posts
    if File.exist?(seeds_dir.join("posts.json"))
      data = JSON.parse(File.read(seeds_dir.join("posts.json")))
      data.each do |attrs|
        bundle_root_url = attrs.delete("_bundle_root_url")
        author_email = attrs.delete("_author_email")
        bundle_id = bundle_map[bundle_root_url]
        author = User.find_by(email: author_email) || User.find_by(admin: true)

        Post.find_or_create_by!(slug: attrs["slug"]) do |p|
          p.assign_attributes(attrs.except("slug", "content_bundle_id", "author_id", "approved_by_id"))
          p.content_bundle_id = bundle_id
          p.author = author
        end
      end
      puts "Posts: #{data.count} imported"
    end

    # Import ContentClassifications
    if File.exist?(seeds_dir.join("content_classifications.json"))
      data = JSON.parse(File.read(seeds_dir.join("content_classifications.json")))
      data.each do |attrs|
        source_url = attrs.delete("_content_source_url")
        channel_name = attrs.delete("_channel_name")
        source_id = source_map[source_url]
        channel_id = channel_map[channel_name]
        next unless source_id && channel_id

        ContentClassification.find_or_create_by!(
          content_source_id: source_id,
          channel_id: channel_id
        ) do |c|
          c.assign_attributes(attrs.except("content_source_id", "channel_id"))
        end
      end
      puts "ContentClassifications: #{data.count} imported"
    end

    # Import PostClassifications
    if File.exist?(seeds_dir.join("post_classifications.json"))
      data = JSON.parse(File.read(seeds_dir.join("post_classifications.json")))
      post_slug_map = Post.pluck(:slug, :id).to_h
      data.each do |attrs|
        post_slug = attrs.delete("_post_slug")
        channel_name = attrs.delete("_channel_name")
        post_id = post_slug_map[post_slug]
        channel_id = channel_map[channel_name]
        next unless post_id && channel_id

        PostClassification.find_or_create_by!(
          post_id: post_id,
          channel_id: channel_id
        ) do |pc|
          pc.assign_attributes(attrs.except("post_id", "channel_id"))
        end
      end
      puts "PostClassifications: #{data.count} imported"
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

    puts ""
    puts "Import complete!"
    puts ""
    puts "NEXT STEP: Regenerate embeddings (ContentChunks):"
    puts "  bin/rails runner \"ContentSource.find_each { |s| ContentIngestionService.new(s).ingest if s.content_chunks.empty? }\""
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
end
