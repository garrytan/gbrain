# frozen_string_literal: true

# Encapsulates admin panel session state.
#
# Owns the session/cookie layer for admin newsroom selection.
# Does NOT write to Current — the controller decides what to do
# with the resolved newsroom.
#
#   admin_session = AdminSession.new(user: current_user, session: session)
#   admin_session.access?        # => can they enter admin?
#   admin_session.newsroom       # => Newsroom AR model (resolved from session)
#   admin_session.newsrooms      # => newsrooms they can see
#   admin_session.switch_newsroom(newsroom)  # => persist selection to session
#
class AdminSession
  attr_reader :user

  def initialize(user:, session:)
    @user = user
    @session = session
  end

  # Can this user access the admin panel at all?
  # System admins always can. Non-admins need at least one NewsroomMembership.
  def access?
    system_admin? || user&.newsroom_memberships&.any? || false
  end

  def system_admin?
    user&.admin? || false
  end

  # The newsroom currently selected in the admin panel.
  # Resolves from session, validates against available newsrooms,
  # falls back to first available.
  def newsroom
    @newsroom ||= resolve_newsroom
  end

  # Newsrooms this user can see in the admin dropdown.
  # System admins see all. Non-admins see only their memberships.
  def newsrooms
    @newsrooms ||= if system_admin?
      Newsroom.order(:name)
    else
      Newsroom.joins(:newsroom_memberships)
              .where(newsroom_memberships: { user: user })
              .order(:name)
    end
  end

  # Switch the admin panel to a different newsroom.
  # Validates the user has access, persists to session.
  def switch_newsroom(newsroom)
    return false unless newsroom && newsrooms.exists?(id: newsroom.id)
    @session[:admin_newsroom_id] = newsroom.id
    @newsroom = newsroom
    true
  end

  private

  def resolve_newsroom
    if @session[:admin_newsroom_id].present?
      stored = Newsroom.find_by(id: @session[:admin_newsroom_id])
      return stored if stored && newsrooms.exists?(id: stored.id)
      @session.delete(:admin_newsroom_id)
    end
    newsrooms.first
  end
end
