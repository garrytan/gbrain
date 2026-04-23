module PostEditorShell
  extend ActiveSupport::Concern

  included do
    layout "newsrooms_post_editor"
    before_action :set_post
    before_action :set_conversation
  end

  private

  def set_conversation
    @conversation = ChatConversation.visible.find_or_create_by!(
      user: current_user,
      context_type: "Post",
      context_id: @post.id,
    )
  end
end
