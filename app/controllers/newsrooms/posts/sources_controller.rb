module Newsrooms
  module Posts
    class SourcesController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:author, :editor, :admin]

      def show
        @bundle = @post.content_bundle
        @bundle_items = @bundle&.content_bundle_items&.includes(:content_source)&.order(:position) || []
      end
    end
  end
end
