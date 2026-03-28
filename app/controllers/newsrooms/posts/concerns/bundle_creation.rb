module Newsrooms
  module Posts
    module Concerns
      module BundleCreation
        private

        def create_bundle_for_post(post)
          placeholder_source = ContentSource.create!(
            source_type: :uploaded_image,
            source_url: "upload://post-#{post.id}-#{SecureRandom.uuid}",
            title: post.title.presence || "Manual upload bundle",
            crawl_status: :crawl_complete
          )

          bundle = ContentBundle.create!(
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
    end
  end
end
