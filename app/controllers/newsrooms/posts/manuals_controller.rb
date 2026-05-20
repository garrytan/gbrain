module Newsrooms
  module Posts
    class ManualsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]

      # POST /newsrooms/:newsroom_id/posts/manual
      #
      # No upfront "fill out title/subtitle/tldr/body before creating" form.
      # Click "Write manually" → create a stub draft → redirect to the
      # post's canonical newsroom URL (preview). The preview controller
      # has a "placeholder? → /edit" redirect, so a fresh stub bounces
      # straight into the editor. Putting the redirect there (not here)
      # means bookmarks-to-empty-drafts also land on the editor, and any
      # future "create empty" flow gets the same UX for free.
      def create
        @post = Post.new(
          author: current_user,
          newsroom: @newsroom,
          title: "Untitled",
          display_date: Time.current,
          generation_status: "manual"
        )

        if @post.save
          @post.post_authors.create!(user_id: current_user.id, position: 0)
          redirect_to newsrooms_post_preview_path(@newsroom, @post),
            notice: "Draft created. Add a title and content below."
        else
          # Only validation that could fail is title presence, and we set
          # "Untitled" — but if something else trips (DB constraint, etc.),
          # bounce back to the chooser with the error rather than dropping
          # the user on a dead screen.
          redirect_to new_newsrooms_post_path(@newsroom),
            alert: "Couldn't create draft: #{@post.errors.full_messages.to_sentence}"
        end
      end
    end
  end
end
