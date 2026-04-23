module Newsrooms
  module Posts
    class ResearchController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:author, :editor, :admin]

      def show; end
    end
  end
end
