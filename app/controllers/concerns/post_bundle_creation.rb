module PostBundleCreation
  extend ActiveSupport::Concern

  private

  # Creates a placeholder ContentBundle for a manually-uploaded post,
  # so downstream code (media items, RAG, etc.) has a bundle to attach to.
  # The bundle inherits the post's newsroom — manual uploads stay in the
  # newsroom they were uploaded to.
  def create_bundle_for_post(post)
    placeholder_source = ContentSource.create!(
      newsroom: post.newsroom,
      source_type: :uploaded_image,
      source_url: "upload://post-#{post.id}-#{SecureRandom.uuid}",
      title: post.title.presence || "Manual upload bundle",
      crawl_status: :crawl_complete
    )

    bundle = ContentBundle.create!(
      newsroom: post.newsroom,
      root_content_source: placeholder_source,
      bundle_type: :single,
      completeness_status: :bundle_complete,
      metadata: { "created_for" => "manual_upload", "post_id" => post.id }
    )

    bundle.content_bundle_items.create!(
      content_source: placeholder_source,
      role: :root,
      position: 0
    )

    post.update!(content_bundle: bundle)
    bundle
  end
end
