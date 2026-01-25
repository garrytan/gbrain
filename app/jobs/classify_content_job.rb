class ClassifyContentJob < ApplicationJob
  queue_as :default

  def perform(content_bundle_id)
    bundle = ContentBundle.find_by(id: content_bundle_id)
    return unless bundle

    # Only classify @garrytan content
    return unless bundle.root_content_source&.metadata&.dig("author_username") == "garrytan"

    ChannelClassificationService.new(verbose: false).classify_bundle(bundle)
  end
end
